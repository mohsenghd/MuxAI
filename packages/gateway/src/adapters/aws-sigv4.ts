// AWS Signature Version 4, checked 2026-12-23 against
//   https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
//   https://github.com/boto/botocore/blob/develop/botocore/auth.py (second encoding of the path outside S3)
import { createHash, createHmac } from 'node:crypto';

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** Encodes everything but A-Z a-z 0-9 - . _ ~ */
export const uriEncode = (text: string): string =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac('sha256', key).update(data).digest();
const byName = ([a]: [string, string], [b]: [string, string]): number => (a < b ? -1 : 1);

/** Headers to send: the given ones, date, session token and signature. `fetch` adds `host` itself. */
export function signAws(
  request: { method: string; url: URL; headers?: Record<string, string>; body?: string },
  credentials: AwsCredentials,
  scope: { region: string; service: string },
  now = new Date(),
): Record<string, string> {
  const { method, url, body = '' } = request;
  const timestamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const date = timestamp.slice(0, 8);
  const headers: Record<string, string> = {
    ...request.headers,
    'x-amz-date': timestamp,
    ...(credentials.sessionToken ? { 'x-amz-security-token': credentials.sessionToken } : {}),
  };
  const signed = Object.entries({ ...headers, host: url.host })
    .map(([name, value]): [string, string] => [
      name.toLowerCase(),
      value.trim().replace(/ +/g, ' '),
    ])
    .sort(byName);
  const signedNames = signed.map(([name]) => name).join(';');
  const canonical = [
    method,
    // The path is already encoded once, as it is sent.
    url.pathname.split('/').map(uriEncode).join('/'),
    [...url.searchParams]
      .map(([name, value]): [string, string] => [uriEncode(name), uriEncode(value)])
      .sort(byName)
      .map((pair) => pair.join('='))
      .join('&'),
    ...signed.map((pair) => pair.join(':')),
    '',
    signedNames,
    sha256(body),
  ].join('\n');
  const credentialScope = `${date}/${scope.region}/${scope.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', timestamp, credentialScope, sha256(canonical)].join('\n');
  const key = [scope.region, scope.service, 'aws4_request'].reduce(
    hmac,
    hmac(`AWS4${credentials.secretAccessKey}`, date),
  );
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedNames}, Signature=${hmac(key, toSign).toString('hex')}`,
  };
}
