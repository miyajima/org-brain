import { constants, createWriteStream } from "node:fs";
import { mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { requestEngine } from "./wiki-engine-process.mjs";

const version = 1;
const hostFileOperations = new Set(["backup", "export", "restore_backup", "migrate", "ingest_folder"]);
const uploadLimits = new Map([["ingest", 64_000_000], ["capture", 256_000]]);
const hasHostPath = (input) => ["file", "from", "folder", "output"].some((key) => key in input);

export function wikiSshTarget(value = "") {
  if (value && (value !== value.trim() || !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u.test(value)))
    throw new Error("invalid_wiki_ssh_target: use an SSH host alias or user@host");
  return value;
}

export async function requestRemoteWiki(target, input) {
  if (hostFileOperations.has(input.op))
    throw new Error("wiki_remote_host_operation: run this command on the Wiki host");
  const { file, ...request } = input;
  if (hasHostPath(request)) throw new Error("wiki_remote_path_rejected");
  const args = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=10",
    "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oForwardX11=no", "--", target, "orgbrain wiki remote-stdio"];
  if (file === undefined) return requestEngine("ssh", args, { version, input: request }, { jsonLine: true });

  const limit = uploadLimits.get(input.op);
  if (!limit || typeof file !== "string" || !file) throw new Error("wiki_remote_path_rejected");
  const path = resolve(file);
  if (await realpath(path) !== path) throw new Error("source_symlink");
  const source = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await source.stat();
    if (!stat.isFile()) throw new Error("wiki_source_not_regular_file");
    if (stat.size > limit) throw new Error("source_too_large");
    request.name ??= basename(path);
    return await requestEngine("ssh", args, { version, input: request, upload_size: stat.size }, {
      jsonLine: true, upload: source.createReadStream(),
    });
  } finally {
    await source.close();
  }
}

export async function serveRemoteWiki(wiki, stdin, epoch) {
  const bytes = stdin[Symbol.asyncIterator]();
  const header = [];
  let headerSize = 0;
  let firstBodyChunk;
  for (;;) {
    const next = await bytes.next();
    if (next.done) throw new Error("wiki_remote_invalid_request");
    const boundary = next.value.indexOf(10);
    const part = boundary === -1 ? next.value : next.value.subarray(0, boundary);
    headerSize += part.length;
    if (headerSize > 16_000_000) throw new Error("request_too_large");
    header.push(part);
    if (boundary === -1) continue;
    firstBodyChunk = next.value.subarray(boundary + 1);
    break;
  }
  const { version: requestVersion, input, upload_size: uploadSize } = JSON.parse(Buffer.concat(header).toString("utf8")) ?? {};
  if (requestVersion !== version || !input || typeof input.op !== "string" || Array.isArray(input))
    throw new Error("wiki_remote_invalid_request");
  if (hasHostPath(input) || hostFileOperations.has(input.op)) throw new Error("wiki_remote_path_rejected");

  if (uploadSize === undefined) {
    if (firstBodyChunk.length || !(await bytes.next()).done) throw new Error("wiki_remote_unexpected_upload");
    return wiki.request(input, epoch);
  }
  const limit = uploadLimits.get(input.op);
  if (!Number.isSafeInteger(uploadSize) || uploadSize < 0 || !limit || uploadSize > limit || typeof input.name !== "string")
    throw new Error("wiki_remote_invalid_upload");

  async function* upload() {
    let received = 0;
    let next = { value: firstBodyChunk, done: false };
    while (!next.done) {
      received += next.value.length;
      if (received > uploadSize) throw new Error("wiki_remote_upload_size_mismatch");
      yield next.value;
      next = await bytes.next();
    }
    if (received !== uploadSize) throw new Error("wiki_remote_upload_size_mismatch");
  }

  const directory = await mkdtemp(join(await realpath(tmpdir()), "orgbrain-wiki-upload-"));
  try {
    const file = join(directory, "source");
    await pipeline(Readable.from(upload()), createWriteStream(file, { flags: "wx", mode: 0o600 }));
    return await wiki.request({ ...input, file }, epoch);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
