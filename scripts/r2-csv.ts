import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const getEnvOrThrow = (key: string): string => {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing environment variable: ${key}`);
  }
  return value;
};

export const connectCsvBackup = () => {
  const bucketName = getEnvOrThrow("R2_BUCKET_NAME");
  const client = new S3Client({
    region: "auto",
    endpoint: getEnvOrThrow("R2_ENDPOINT"),
    credentials: {
      accessKeyId: getEnvOrThrow("R2_ACCESS_KEY_ID"),
      secretAccessKey: getEnvOrThrow("R2_SECRET_ACCESS_KEY"),
    },
  });
  return { client, bucketName };
};

export const putCsv = async (
  client: S3Client,
  bucket: string,
  key: string,
  content: Buffer,
  metadata?: Record<string, string>,
): Promise<void> => {
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: content,
      ContentType: "text/csv",
      Metadata: {
        "upload-date": new Date().toISOString(),
        "md5-hash": createHash("md5").update(content).digest("hex"),
        ...metadata,
      },
    }),
  );
};

const fileExistsInR2 = async (
  client: S3Client,
  bucket: string,
  key: string,
): Promise<boolean> => {
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
};

export const uploadCsvIfNeeded = async (
  client: S3Client,
  bucket: string,
  localPath: string,
  key: string,
  force: boolean,
): Promise<boolean> => {
  const content = readFileSync(localPath);
  if (!force && (await fileExistsInR2(client, bucket, key))) {
    return false;
  }

  await putCsv(client, bucket, key, content);
  return true;
};
