import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";

import { type EnvSource, readEnv } from "../../utils/env.ts";
import { ServiceConfigurationError } from "../service-config.ts";
import {
  normalizeStorageKey,
  type StorageObjectHead,
  StorageObjectNotFoundError,
  type StorageService,
} from "./types.ts";

// Amazon S3 storage, for installs that run on AWS (for example on ECS),
// where the container's own disk is lost on every restart.
//
// The bucket stays private: every read goes through the app, which checks
// who is asking first. Credentials come from the SDK's default chain, which
// on ECS is the task role, so no keys are set here.

/** The part of the S3 client this driver uses. Replaced by a fake in tests. */
export type S3StorageClient = Pick<S3Client, "send">;

type CreateS3StorageServiceOptions = {
  client?: S3StorageClient;
  env?: EnvSource;
};

function errorStatus(error: unknown): number | undefined {
  return error instanceof S3ServiceException
    ? error.$metadata.httpStatusCode
    : undefined;
}

function isMissingObjectError(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    (error.name === "NoSuchKey" ||
      error.name === "NotFound" ||
      error.$metadata.httpStatusCode === 404)
  );
}

export function createS3StorageService({
  client,
  env = process.env,
}: CreateS3StorageServiceOptions = {}): StorageService {
  const configuredBucket = readEnv(env, "S3_BUCKET");

  if (!configuredBucket) {
    throw new ServiceConfigurationError("storage", ["S3_BUCKET"]);
  }

  const bucketName: string = configuredBucket;

  // An optional folder inside the bucket, so one bucket can hold more than
  // one install. Kept free of slashes at either end.
  const prefix = (readEnv(env, "S3_PREFIX") ?? "").replace(/^\/+|\/+$/g, "");
  const s3 =
    client ??
    new S3Client({
      region: readEnv(env, "S3_REGION") ?? readEnv(env, "AWS_REGION"),
    });

  function objectKey(key: string) {
    const normalizedKey = normalizeStorageKey(key);

    return {
      normalizedKey,
      s3Key: prefix ? `${prefix}/${normalizedKey}` : normalizedKey,
    };
  }

  async function fetchObject(key: string) {
    const { normalizedKey, s3Key } = objectKey(key);

    try {
      const result = await s3.send(
        new GetObjectCommand({ Bucket: bucketName, Key: s3Key }),
      );

      if (!result.Body) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }

      return { body: result.Body, normalizedKey, result };
    } catch (error) {
      if (isMissingObjectError(error)) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }

      throw error;
    }
  }

  async function headObject(key: string): Promise<StorageObjectHead> {
    const { normalizedKey, s3Key } = objectKey(key);

    try {
      const metadata = await s3.send(
        new HeadObjectCommand({ Bucket: bucketName, Key: s3Key }),
      );

      return {
        bucketName: bucketName,
        contentLength: metadata.ContentLength,
        contentType: metadata.ContentType,
        etag: metadata.ETag,
        exists: true,
        key: normalizedKey,
      };
    } catch (error) {
      if (isMissingObjectError(error)) {
        return { bucketName: bucketName, exists: false, key: normalizedKey };
      }

      throw error;
    }
  }

  return {
    async deleteObject(key) {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: bucketName,
          Key: objectKey(key).s3Key,
        }),
      );
    },
    async getObject(key) {
      const { body, normalizedKey, result } = await fetchObject(key);
      const bytes = await body.transformToByteArray();

      return {
        body: bytes,
        bucketName: bucketName,
        contentLength: bytes.byteLength,
        contentType: result.ContentType,
        etag: result.ETag,
        key: normalizedKey,
      };
    },
    async getObjectStream(key) {
      const { body, normalizedKey, result } = await fetchObject(key);

      return {
        bucketName: bucketName,
        contentLength: result.ContentLength,
        contentType: result.ContentType,
        key: normalizedKey,
        stream: body.transformToWebStream() as ReadableStream<Uint8Array>,
      };
    },
    headObject,
    async putObject(input) {
      const { normalizedKey, s3Key } = objectKey(input.key);

      try {
        await s3.send(
          new PutObjectCommand({
            Body: input.body,
            Bucket: bucketName,
            ContentType: input.contentType,
            // S3 itself refuses the write when something is already stored
            // under the key, so of two writers that arrive together exactly
            // one is kept.
            ...(input.keepExisting ? { IfNoneMatch: "*" } : {}),
            Key: s3Key,
          }),
        );
      } catch (error) {
        // 412: an object is there, which is what was asked for. 409: another
        // conditional write to the same key was in flight; it is kept only if
        // it landed. Any other failure is still a failure.
        const status = errorStatus(error);
        const kept =
          input.keepExisting &&
          (status === 412 ||
            (status === 409 && (await headObject(normalizedKey)).exists));

        if (!kept) {
          throw error;
        }
      }

      return { bucketName: bucketName, key: normalizedKey };
    },
  };
}
