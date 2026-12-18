import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { hexToBase64 } from './checksum';
import type { ArtifactStorageConfig } from './config';

/** What a client must do to store one object. `url` is a bearer secret until `expiresAt`. */
export interface UploadTarget {
  url: string;
  method: 'PUT';
  /** Headers the PUT must carry exactly; they are signed. Content-Length is signed too. */
  headers: Record<string, string>;
  expiresAt: Date;
}

export interface StoredObject {
  size: number;
  serverSideEncryption: string | null;
  /** Base64 SHA-256 the store verified on upload, when it reports one. */
  sha256Base64: string | null;
}

/**
 * The bucket, behind the S3 API (AWS S3 or MinIO). Presigning happens offline; head, delete and
 * the bucket check talk to the store. URLs this class returns are never logged.
 */
export class ArtifactStore {
  /** Signs URLs for the address Nodes and browsers reach. */
  private readonly signer: S3Client;
  /** The Hub's own calls, possibly through an internal address. */
  private readonly client: S3Client;

  constructor(private readonly config: ArtifactStorageConfig) {
    const base: S3ClientConfig = {
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      // Only the checksum we sign; no SDK-added CRC headers a Node would have to reproduce.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      ...(config.accessKeyId
        ? {
            credentials: {
              accessKeyId: config.accessKeyId,
              secretAccessKey: config.secretAccessKey!,
            },
          }
        : {}),
    };
    this.client = new S3Client({ ...base, endpoint: config.endpoint });
    this.signer = new S3Client({ ...base, endpoint: config.publicEndpoint ?? config.endpoint });
  }

  get bucket(): string {
    return this.config.bucket;
  }

  async presignUpload(object: {
    key: string;
    contentType: string;
    size: number;
    sha256Hex: string;
  }): Promise<UploadTarget> {
    const headers: Record<string, string> = {
      'content-type': object.contentType,
      'x-amz-checksum-sha256': hexToBase64(object.sha256Hex),
      'x-amz-server-side-encryption': this.config.sse,
    };
    if (this.config.sse === 'aws:kms') {
      headers['x-amz-server-side-encryption-aws-kms-key-id'] = this.config.kmsKeyId!;
    }
    const command = new PutObjectCommand({
      Bucket: this.config.bucket,
      Key: object.key,
      ContentType: object.contentType,
      ContentLength: object.size,
      ChecksumSHA256: headers['x-amz-checksum-sha256'],
      ServerSideEncryption: this.config.sse,
      ...(this.config.sse === 'aws:kms' ? { SSEKMSKeyId: this.config.kmsKeyId } : {}),
    });
    const signed = new Set(['content-length', ...Object.keys(headers)]);
    const expiresIn = this.config.uploadTtlSeconds;
    const url = await getSignedUrl(this.signer, command, {
      expiresIn,
      signableHeaders: signed,
      // Keep them headers: as query parameters the store would not require them.
      unhoistableHeaders: signed,
    });
    return { url, method: 'PUT', headers, expiresAt: new Date(Date.now() + expiresIn * 1000) };
  }

  /** `ttlSeconds`: a lifetime other than the configured one, for a reader that starts late. */
  async presignDownload(
    object: { key: string; contentType: string; fileName: string },
    ttlSeconds?: number,
  ): Promise<{ url: string; expiresAt: Date }> {
    const expiresIn = ttlSeconds ?? this.config.downloadTtlSeconds;
    const url = await getSignedUrl(
      this.signer,
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: object.key,
        ResponseContentType: object.contentType,
        ResponseContentDisposition: contentDisposition(object.fileName),
        ResponseCacheControl: 'private, no-store',
      }),
      { expiresIn },
    );
    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000) };
  }

  /** The stored object, or null when there is none. */
  async head(key: string): Promise<StoredObject | null> {
    try {
      const out = await this.client.send(
        new HeadObjectCommand({ Bucket: this.config.bucket, Key: key, ChecksumMode: 'ENABLED' }),
      );
      return {
        size: Number(out.ContentLength ?? -1),
        serverSideEncryption: out.ServerSideEncryption ?? null,
        sha256Base64: out.ChecksumSHA256 ?? null,
      };
    } catch (err: any) {
      if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }

  /** The whole object as a stream (bug reports, ADR-0036). */
  async open(key: string): Promise<NodeJS.ReadableStream> {
    const out = await this.client.send(
      new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
    );
    return out.Body as unknown as NodeJS.ReadableStream;
  }

  /** `length` bytes of the object from `offset`, for reading an archive's index in place. */
  async readRange(key: string, offset: number, length: number): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    const out = await this.client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Range: `bytes=${offset}-${offset + length - 1}`,
      }),
    );
    const bytes = Buffer.from(await out.Body!.transformToByteArray());
    if (bytes.length !== length) throw new Error(`short read of ${key}`);
    return bytes;
  }

  /** `length` bytes of the object from `offset` as a stream: a cut recording's samples. */
  async openRange(key: string, offset: number, length: number): Promise<NodeJS.ReadableStream> {
    if (length <= 0) throw new Error('empty range');
    const out = await this.client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Range: `bytes=${offset}-${offset + length - 1}`,
      }),
    );
    return out.Body as unknown as NodeJS.ReadableStream;
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }));
  }

  /** Whether the bucket answers, for readiness: never creates it (an open route calls this). */
  async bucketReachable(): Promise<boolean> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.config.bucket }));
    return true;
  }

  /** True when the bucket exists (after creating it, when configured to). */
  async checkBucket(): Promise<boolean> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.config.bucket }));
      return true;
    } catch (err: any) {
      const missing = err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404;
      if (!missing || !this.config.createBucket) {
        if (missing) return false;
        throw err;
      }
    }
    await this.client.send(new CreateBucketCommand({ Bucket: this.config.bucket }));
    return true;
  }

  close(): void {
    this.client.destroy();
    this.signer.destroy();
  }
}

/** `attachment` with an ASCII fallback and the RFC 5987 UTF-8 name. */
export function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
