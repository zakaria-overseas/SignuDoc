import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3ServiceException,
} from "@aws-sdk/client-s3";

import { ServiceConfigurationError } from "../service-config.ts";
import { resolveStorageDriver, supportsDirectUploads } from "./driver.ts";
import { createS3StorageService, type S3StorageClient } from "./s3.ts";
import { StorageObjectNotFoundError } from "./types.ts";

type StoredObject = { body: Uint8Array; contentType?: string };

function s3Error(name: string, httpStatusCode: number) {
  return new S3ServiceException({
    $fault: "client",
    $metadata: { httpStatusCode },
    message: name,
    name,
  });
}

// An in-memory stand-in for S3 that answers the four commands the driver
// sends the way S3 does, and records what it was sent.
function createFakeS3Client(
  options: { failPutWith?: S3ServiceException } = {},
) {
  const objects = new Map<string, StoredObject>();
  const sent: unknown[] = [];

  function body(bytes: Uint8Array) {
    return {
      transformToByteArray: async () => bytes,
      transformToWebStream: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
    };
  }

  const client = {
    async send(command: unknown) {
      sent.push(command);

      if (command instanceof PutObjectCommand) {
        const { Body, ContentType, IfNoneMatch, Key } = command.input;

        if (options.failPutWith) {
          throw options.failPutWith;
        }

        if (IfNoneMatch === "*" && objects.has(Key!)) {
          throw s3Error("PreconditionFailed", 412);
        }

        objects.set(Key!, {
          body: Body as Uint8Array,
          contentType: ContentType,
        });

        return { ETag: '"etag"' };
      }

      if (command instanceof GetObjectCommand) {
        const object = objects.get(command.input.Key!);

        if (!object) {
          throw s3Error("NoSuchKey", 404);
        }

        return {
          Body: body(object.body),
          ContentLength: object.body.byteLength,
          ContentType: object.contentType,
          ETag: '"etag"',
        };
      }

      if (command instanceof HeadObjectCommand) {
        const object = objects.get(command.input.Key!);

        if (!object) {
          // HeadObject has no body, so S3 answers a bare 404 "NotFound".
          throw s3Error("NotFound", 404);
        }

        return {
          ContentLength: object.body.byteLength,
          ContentType: object.contentType,
          ETag: '"etag"',
        };
      }

      if (command instanceof DeleteObjectCommand) {
        objects.delete(command.input.Key!);

        return {};
      }

      throw new Error("Unexpected command");
    },
  };

  return { client: client as unknown as S3StorageClient, objects, sent };
}

const env = { S3_BUCKET: "signudoc-test" };

test("objects are written to the bucket and read back whole and as a stream", async () => {
  const fake = createFakeS3Client();
  const storage = createS3StorageService({ client: fake.client, env });
  const body = new TextEncoder().encode("%PDF-1.7 signed");

  const ref = await storage.putObject({
    body,
    contentType: "application/pdf",
    key: "/envelopes/e1/signed.pdf",
  });

  assert.deepEqual(ref, {
    bucketName: "signudoc-test",
    key: "envelopes/e1/signed.pdf",
  });

  const put = fake.sent[0] as PutObjectCommand;
  assert.equal(put.input.Bucket, "signudoc-test");
  assert.equal(put.input.Key, "envelopes/e1/signed.pdf");
  assert.equal(put.input.ContentType, "application/pdf");
  assert.equal(put.input.IfNoneMatch, undefined);

  const object = await storage.getObject("envelopes/e1/signed.pdf");
  assert.deepEqual(object.body, body);
  assert.equal(object.contentType, "application/pdf");
  assert.equal(object.contentLength, body.byteLength);

  const streamed = await storage.getObjectStream("envelopes/e1/signed.pdf");
  assert.equal(streamed.contentLength, body.byteLength);
  assert.deepEqual(
    new Uint8Array(await new Response(streamed.stream).arrayBuffer()),
    body,
  );

  const head = await storage.headObject("envelopes/e1/signed.pdf");
  assert.equal(head.exists, true);
  assert.equal(head.contentType, "application/pdf");
});

test("a write without keepExisting replaces what was there", async () => {
  const fake = createFakeS3Client();
  const storage = createS3StorageService({ client: fake.client, env });

  await storage.putObject({
    body: new Uint8Array([1]),
    contentType: "application/pdf",
    key: "a.pdf",
  });
  await storage.putObject({
    body: new Uint8Array([2]),
    contentType: "application/pdf",
    key: "a.pdf",
  });

  assert.deepEqual(fake.objects.get("a.pdf")?.body, new Uint8Array([2]));
});

test("an object that is to be kept is not written over", async () => {
  const fake = createFakeS3Client();
  const storage = createS3StorageService({ client: fake.client, env });

  await storage.putObject({
    body: new Uint8Array([1]),
    contentType: "application/pdf",
    keepExisting: true,
    key: "a.pdf",
  });
  await storage.putObject({
    body: new Uint8Array([2]),
    contentType: "application/pdf",
    keepExisting: true,
    key: "a.pdf",
  });

  assert.equal((fake.sent[0] as PutObjectCommand).input.IfNoneMatch, "*");
  assert.deepEqual(fake.objects.get("a.pdf")?.body, new Uint8Array([1]));
});

test("a conditional write that loses a race is kept only if the other write landed", async () => {
  const conflict = s3Error("ConditionalRequestConflict", 409);
  const fake = createFakeS3Client({ failPutWith: conflict });
  const storage = createS3StorageService({ client: fake.client, env });

  await assert.rejects(
    storage.putObject({
      body: new Uint8Array([1]),
      contentType: "application/pdf",
      keepExisting: true,
      key: "a.pdf",
    }),
    (error) => error === conflict,
  );

  fake.objects.set("a.pdf", { body: new Uint8Array([9]) });

  await storage.putObject({
    body: new Uint8Array([1]),
    contentType: "application/pdf",
    keepExisting: true,
    key: "a.pdf",
  });
  assert.deepEqual(fake.objects.get("a.pdf")?.body, new Uint8Array([9]));
});

test("a write that fails for another reason is still a failure", async () => {
  const denied = s3Error("AccessDenied", 403);
  const fake = createFakeS3Client({ failPutWith: denied });
  const storage = createS3StorageService({ client: fake.client, env });

  await assert.rejects(
    storage.putObject({
      body: new Uint8Array([1]),
      contentType: "application/pdf",
      keepExisting: true,
      key: "a.pdf",
    }),
    (error) => error === denied,
  );
});

test("a missing object is reported as missing", async () => {
  const fake = createFakeS3Client();
  const storage = createS3StorageService({ client: fake.client, env });

  await assert.rejects(
    storage.getObject("missing.pdf"),
    StorageObjectNotFoundError,
  );
  await assert.rejects(
    storage.getObjectStream("missing.pdf"),
    StorageObjectNotFoundError,
  );
  assert.deepEqual(await storage.headObject("missing.pdf"), {
    bucketName: "signudoc-test",
    exists: false,
    key: "missing.pdf",
  });
});

test("objects are deleted from the bucket", async () => {
  const fake = createFakeS3Client();
  const storage = createS3StorageService({ client: fake.client, env });

  await storage.putObject({
    body: new Uint8Array([1]),
    contentType: "application/pdf",
    key: "a.pdf",
  });
  await storage.deleteObject("a.pdf");

  assert.equal(fake.objects.has("a.pdf"), false);
});

test("a prefix puts every object in a folder of the bucket", async () => {
  const fake = createFakeS3Client();
  const storage = createS3StorageService({
    client: fake.client,
    env: { ...env, S3_PREFIX: "/signudoc/" },
  });

  const ref = await storage.putObject({
    body: new Uint8Array([1]),
    contentType: "application/pdf",
    key: "a.pdf",
  });

  assert.equal(ref.key, "a.pdf");
  assert.equal(fake.objects.has("signudoc/a.pdf"), true);
  assert.equal((await storage.headObject("a.pdf")).exists, true);
});

test("the S3 store needs a bucket", () => {
  assert.throws(
    () =>
      createS3StorageService({ client: createFakeS3Client().client, env: {} }),
    ServiceConfigurationError,
  );
});

test("a configured bucket picks S3 unless Blob or STORAGE_DRIVER says otherwise", () => {
  assert.equal(resolveStorageDriver(env), "s3");
  assert.equal(resolveStorageDriver({ STORAGE_DRIVER: "S3" }), "s3");
  assert.equal(
    resolveStorageDriver({ ...env, STORAGE_DRIVER: "local" }),
    "local",
  );
  assert.equal(
    resolveStorageDriver({ ...env, BLOB_READ_WRITE_TOKEN: "token" }),
    "blob",
  );
  assert.equal(resolveStorageDriver({ S3_BUCKET: " " }), "local");
  // Uploads go through the app: ECS has no request size cap to work around.
  assert.equal(supportsDirectUploads(env), false);
});
