import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { Buffer } from "buffer";
import { Args, resizeBuffer, getS3File, Config } from "./lib.js";
import { URLSearchParams } from "url";

function sendOriginError(response: ResponseStream, statusCode: number): void {
  const stream = awslambda.HttpResponseStream.from(response, {
    statusCode,
    headers: statusCode === 404
      ? { "Content-Type": "text/html" }
      : { "Content-Type": "text/plain", "Cache-Control": "no-store" },
  });
  stream.write(statusCode === 404 ? "File not found." : "Image origin unavailable.");
  stream.end();
}

const streamify_handler: StreamifyHandler = async (event, response) => {
  const region = process.env.S3_REGION!;
  const bucket = process.env.S3_BUCKET!;
  const config: Config = {
    region: region,
    bucket: bucket,
  };
  const key = decodeURIComponent(event.rawPath.substring(1)).replace(
    "/tachyon/",
    "/"
  );
  const args = (event.queryStringParameters || {}) as unknown as Args & {
    "X-Amz-Expires"?: string;
    presign?: string;
    key: string;
    original?: boolean;
  };
  args.key = key;
  args.webp = args.original ? false : true;
  // If there is a presign param, we need to decode it and add it to the args.
  if (args.presign) {
    const presignArgs = new URLSearchParams(args.presign);
    for (const [key, value] of presignArgs.entries()) {
      args[key as keyof Args] = value;
    }
    delete args.presign;
  }

  const originalUrl = `${process.env.DOMAIN}/${key}`;
  let buffer: Buffer | undefined;

  try {
    const s3Response = await getS3File(config, key, args);
    if (s3Response.Body === undefined) {
      throw new Error("Not found");
    }
    buffer = Buffer.from(await s3Response.Body.transformToByteArray());
  } catch (error: any) {
    if (error.Code === "NoSuchKey" || error.Code === "AccessDenied") {
      const deadline = AbortSignal.timeout(15_000);
      try {
        const fetchResponse = await fetch(originalUrl, {
          method: "GET",
          signal: deadline,
          headers: {
            "User-Agent": "AreMedia-Tachyon/1.0",
          }
        });
        if (!fetchResponse.ok) {
          const status = fetchResponse.status;
          if (status !== 404) console.error("Image origin returned", status);
          await fetchResponse.body?.cancel();
          return sendOriginError(response, status === 404 || status === 504 ? status : 502);
        }
        buffer = Buffer.from(await fetchResponse.arrayBuffer());
      } catch {
        const status = deadline.aborted ? 504 : 502;
        console.error("Image origin request failed", status);
        return sendOriginError(response, status);
      }
      const command = new PutObjectCommand({ Bucket: bucket, Key: key, Body: buffer });
      const s3Client = new S3Client({ region });
      await s3Client.send(command);
    } else {
      throw error;
    }
  }

  try {
    const originalOrder = Object.keys(event.queryStringParameters || {});
    const { info, data } = await resizeBuffer(buffer!, args, originalOrder);
    buffer = undefined;
    const maxAge = 31536000; // 1 year.
    response = awslambda.HttpResponseStream.from(response, {
      statusCode: 200,
      headers: {
        "Cache-Control": `max-age=${maxAge}`,
        "Last-Modified": new Date().toUTCString(),
        "Content-Type": "image/" + info.format,
      },
    });
    response.write(data);
    response.end();
  } catch {
    console.error("Image processing failed", 500);
    const metadata = {
      statusCode: 500,
      headers: {
        "Content-Type": "text/html",
      },
    };
    response = awslambda.HttpResponseStream.from(response, metadata);
    response.write("Internal server error.");
    response.end();
  }
};

if (typeof awslambda === "undefined") {
  global.awslambda = {
    streamifyResponse(handler: StreamifyHandler): StreamifyHandler {
      return handler;
    },
    HttpResponseStream: {
      from(
        response: ResponseStream,
        metadata: {
          headers?: Record<string, string>;
        }
      ): ResponseStream {
        response.metadata = metadata;
        return response;
      },
    },
  };
}

export const handler = awslambda.streamifyResponse(streamify_handler);
