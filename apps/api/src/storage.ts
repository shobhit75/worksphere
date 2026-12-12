import crypto from "crypto";
import { env } from "./env";

export async function ensureBucket() {
  try {
    await fetch(`${env.s3Endpoint}/${env.s3Bucket}`, { method: "HEAD" });
  } catch {
    // MinIO may not be up yet during unit tests.
  }
  await fetch(`${env.s3Endpoint}/${env.s3Bucket}`, {
    method: "PUT",
    headers: awsHeaders("PUT", `/${env.s3Bucket}`, ""),
  }).catch(() => undefined);
}

function awsHeaders(method: string, pathName: string, body: string | Buffer) {
  const date = new Date().toUTCString();
  const hmac = crypto.createHmac("sha1", env.s3SecretKey);
  const contentType = "application/octet-stream";
  const stringToSign = `${method}\n\n${contentType}\n${date}\n${pathName}`;
  hmac.update(stringToSign);
  const signature = hmac.digest("base64");
  return {
    Date: date,
    "Content-Type": contentType,
    Authorization: `AWS ${env.s3AccessKey}:${signature}`,
  };
}

export async function putObject(key: string, body: Buffer, contentType: string) {
  const pathName = `/${env.s3Bucket}/${key}`;
  const date = new Date().toUTCString();
  const hmac = crypto.createHmac("sha1", env.s3SecretKey);
  const stringToSign = `PUT\n\n${contentType}\n${date}\n${pathName}`;
  hmac.update(stringToSign);
  const signature = hmac.digest("base64");
  const res = await fetch(`${env.s3Endpoint}${pathName}`, {
    method: "PUT",
    headers: {
      Date: date,
      "Content-Type": contentType,
      Authorization: `AWS ${env.s3AccessKey}:${signature}`,
    },
    body: body as unknown as BodyInit,
  });
  if (!res.ok) {
    throw new Error(`S3 put failed ${res.status}`);
  }
  return key;
}

export function publicUrl(key: string) {
  return `${env.s3Endpoint}/${env.s3Bucket}/${key}`;
}
