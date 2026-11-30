import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';

const CREDENTIAL_REF = /^lens:account:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_SECRET_BYTES = 16 * 1024;
const CHUNK_BYTES = 360;
const MAX_CHUNKS = Math.ceil(MAX_SECRET_BYTES / CHUNK_BYTES);
const MAX_STALE_GENERATIONS = MAX_CHUNKS * 2;
const STALE_OVERFLOW = Symbol('credential-stale-overflow');
const META_SUFFIX = ':meta';
const PENDING_SUFFIX = ':pending';
const GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const POWERSHELL_SCRIPT = String.raw`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class LensCredentialApi {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public UInt32 Flags;
    public UInt32 Type;
    public string TargetName;
    public string Comment;
    public FILETIME LastWritten;
    public UInt32 CredentialBlobSize;
    public IntPtr CredentialBlob;
    public UInt32 PersistCount;
    public string AttributeString;
    public string TargetAlias;
    public string UserName;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct FILETIME { public UInt32 Low; public UInt32 High; }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWriteW(ref CREDENTIAL credential, UInt32 flags);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredReadW(string target, UInt32 type, UInt32 flags, out IntPtr credentialPtr);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr credential);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDeleteW(string target, UInt32 type, UInt32 flags);
}
"@
function Write-LensCredential([string]$target, [string]$secret) {
  $bytes = [Text.Encoding]::UTF8.GetBytes($secret)
  $blob = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
  try {
    [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $blob, $bytes.Length)
    $credential = New-Object LensCredentialApi+CREDENTIAL
    $credential.Type = 1
    $credential.TargetName = $target
    $credential.Comment = "Lens account credential"
    $credential.CredentialBlobSize = [UInt32]$bytes.Length
    $credential.CredentialBlob = $blob
    $credential.PersistCount = 2
    $credential.UserName = "lens"
    if (-not [LensCredentialApi]::CredWriteW([ref]$credential, 0)) { throw "write failed" }
  } finally {
    [Runtime.InteropServices.Marshal]::FreeHGlobal($blob)
  }
}
function Read-LensCredential([string]$target) {
  $pointer = [IntPtr]::Zero
  if (-not [LensCredentialApi]::CredReadW($target, 1, 0, [ref]$pointer)) { return $null }
  try {
    $credential = [Runtime.InteropServices.Marshal]::PtrToStructure($pointer, [type][LensCredentialApi+CREDENTIAL])
    $bytes = New-Object byte[] $credential.CredentialBlobSize
    [Runtime.InteropServices.Marshal]::Copy($credential.CredentialBlob, $bytes, 0, $bytes.Length)
    return [Text.Encoding]::UTF8.GetString($bytes)
  } finally {
    [LensCredentialApi]::CredFree($pointer)
  }
}
function Remove-LensCredential([string]$target) {
  if (-not [LensCredentialApi]::CredDeleteW($target, 1, 0)) {
    $errorCode = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($errorCode -ne 1168) { throw "delete failed" }
  }
}
try {
  $inputJson = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $operation = [string]$inputJson.operation
  if ($operation -eq "set_many") {
    foreach ($item in $inputJson.items) { Write-LensCredential ([string]$item.target) ([string]$item.secret) }
    Write-Output '{"ok":true}'
  } elseif ($operation -eq "get_many") {
    $values = @{}
    foreach ($target in $inputJson.targets) { $values[[string]$target] = Read-LensCredential ([string]$target) }
    Write-Output (@{ ok = $true; values = $values } | ConvertTo-Json -Compress -Depth 3)
  } elseif ($operation -eq "delete_many") {
    foreach ($target in $inputJson.targets) { Remove-LensCredential ([string]$target) }
    Write-Output '{"ok":true}'
  } else {
    Write-Output '{"ok":false}'
  }
} catch {
  Write-Output '{"ok":false}'
}
`;

function credentialError() {
  const error = new Error('credential store operation failed');
  error.code = 'credential_store_error';
  return error;
}

function staleLimitError() {
  const error = new Error('credential stale generation limit reached; recover or delete stale credentials');
  error.code = 'credential_stale_limit';
  return error;
}

export function powerShellPath(platform = process.platform, env = process.env) {
  if (platform !== 'win32' || !env.SystemRoot) return null;
  const executable = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return isAbsolute(executable) ? executable : null;
}

async function windowsRunner(payload) {
  return new Promise((resolve, reject) => {
    const executable = powerShellPath();
    if (!executable) return reject(credentialError());
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SCRIPT], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stdout = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, credentialError());
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > MAX_SECRET_BYTES * 2 + 8192) {
        child.kill();
        finish(reject, credentialError());
      }
    });
    child.on('error', () => finish(reject, credentialError()));
    child.on('close', (code) => {
      if (code !== 0) return finish(reject, credentialError());
      try {
        const result = JSON.parse(stdout.trim());
        if (!result?.ok) return finish(reject, credentialError());
        finish(resolve, result);
      } catch {
        finish(reject, credentialError());
      }
    });
    child.stdin.on('error', () => finish(reject, credentialError()));
    child.stdin.end(JSON.stringify(payload));
  });
}

function chunkTarget(ref, generation, index) {
  return `${ref}:chunk:${generation}:${index}`;
}

function generationTargets(ref, generation, chunks) {
  return Array.from({ length: chunks }, (_, index) => chunkTarget(ref, generation, index));
}

function entriesTargets(ref, entries) {
  return entries.flatMap((entry) => generationTargets(ref, entry.generation, entry.chunks));
}

function legacyTargets(ref) {
  return Array.from({ length: MAX_CHUNKS }, (_, index) => `${ref}:chunk:${index}`);
}

function parseMeta(raw, { allowStaleOverflow = false } = {}) {
  if (raw === null || raw === undefined) return null;
  let meta;
  try { meta = JSON.parse(raw); } catch { throw credentialError(); }
  if (meta?.version !== 2 || typeof meta !== 'object') throw credentialError();
  if (meta.state === 'deleted') {
    if (!Array.isArray(meta.generations) || meta.generations.length < 1 || meta.generations.length > MAX_CHUNKS * 2
      || meta.generations.some((entry) => !entry || typeof entry.generation !== 'string' || !GENERATION.test(entry.generation)
        || !Number.isSafeInteger(entry.chunks) || entry.chunks < 1 || entry.chunks > MAX_CHUNKS)) {
      throw credentialError();
    }
    return meta;
  }
  if (meta.state !== 'active' && meta.state !== 'pending' || typeof meta.generation !== 'string' || !GENERATION.test(meta.generation)
    || !Number.isSafeInteger(meta.chunks) || meta.chunks < 1 || meta.chunks > MAX_CHUNKS
    || !Number.isSafeInteger(meta.bytes) || meta.bytes < 1 || meta.bytes > MAX_SECRET_BYTES
    || meta.chunks !== Math.ceil(meta.bytes / CHUNK_BYTES)
    || typeof meta.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(meta.sha256)
    || !Array.isArray(meta.stale) || (!allowStaleOverflow && meta.stale.length > MAX_STALE_GENERATIONS)
    || meta.stale.some((entry) => !entry || typeof entry.generation !== 'string' || !GENERATION.test(entry.generation)
      || !Number.isSafeInteger(entry.chunks) || entry.chunks < 1 || entry.chunks > MAX_CHUNKS)) {
    throw credentialError();
  }
  if (meta.state === 'pending' && (!Array.isArray(meta.generations) || meta.generations.length < 1 || meta.generations.length > MAX_CHUNKS * 2
    || meta.generations.some((entry) => !entry || typeof entry.generation !== 'string' || !GENERATION.test(entry.generation)
      || !Number.isSafeInteger(entry.chunks) || entry.chunks < 1 || entry.chunks > MAX_CHUNKS))) {
    throw credentialError();
  }
  return meta;
}

function decodeChunks(encoded, meta) {
  const chunks = encoded.map((value, index) => {
    if (typeof value !== 'string' || value.length > 480 || !BASE64.test(value)) throw credentialError();
    const bytes = Buffer.from(value, 'base64');
    const expectedLength = index === encoded.length - 1 ? meta.bytes - index * CHUNK_BYTES : CHUNK_BYTES;
    if (bytes.length !== expectedLength || bytes.toString('base64') !== value) throw credentialError();
    return bytes;
  });
  const bytes = Buffer.concat(chunks);
  if (bytes.length !== meta.bytes || createHash('sha256').update(bytes).digest('hex') !== meta.sha256) throw credentialError();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw credentialError(); }
}

export function createCredentialStore({ platform = process.platform, runner = windowsRunner } = {}) {
  const available = platform === 'win32';
  const invoke = async (payload) => {
    if (!available) {
      const error = new Error('credential store unavailable on this platform');
      error.code = 'credential_store_unavailable';
      throw error;
    }
    const result = await runner(payload);
    if (!result?.ok) throw credentialError();
    return result;
  };
  const readMeta = async (ref) => {
    const result = await invoke({ operation: 'get_many', targets: [ref + META_SUFFIX] });
    const raw = result.values?.[ref + META_SUFFIX];
    try {
      return parseMeta(raw);
    } catch (error) {
      if (raw === null || raw === undefined) throw error;
      const recovered = parseMeta(raw, { allowStaleOverflow: true });
      Object.defineProperty(recovered, STALE_OVERFLOW, { value: true });
      return recovered;
    }
  };
  const readPending = async (ref) => {
    const result = await invoke({ operation: 'get_many', targets: [ref + PENDING_SUFFIX] });
    return parseMeta(result.values?.[ref + PENDING_SUFFIX]);
  };
  const tryDelete = async (targets) => {
    if (!targets.length) return true;
    try {
      await invoke({ operation: 'delete_many', targets });
      return true;
    } catch {
      return false;
    }
  };
  return {
    get available() { return available; },
    async set(ref, secret) {
      if (!CREDENTIAL_REF.test(ref)) throw new Error('invalid credential reference');
      if (typeof secret !== 'string' || !secret || Buffer.byteLength(secret) > MAX_SECRET_BYTES) {
        throw new Error('invalid credential secret');
      }
      let previous = await readMeta(ref);
      const previousPending = await readPending(ref);
      if (previous?.[STALE_OVERFLOW]) {
        if (!await tryDelete(entriesTargets(ref, previous.stale))) throw staleLimitError();
        previous = { ...previous, stale: [] };
      }
      const bytes = Buffer.from(secret, 'utf8');
      const chunks = [];
      for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
        chunks.push(bytes.subarray(offset, offset + CHUNK_BYTES).toString('base64'));
      }
      const generation = randomUUID();
      const targets = generationTargets(ref, generation, chunks.length);
      const stale = previousPending?.generations ?? (previous?.state === 'active'
        ? [...previous.stale, { generation: previous.generation, chunks: previous.chunks }]
        : previous?.generations ?? []);
      const uniqueStale = [...new Map(stale.map((entry) => [`${entry.generation}:${entry.chunks}`, entry])).values()];
      if (uniqueStale.length >= MAX_STALE_GENERATIONS) throw staleLimitError();
      const active = {
        version: 2,
        state: 'active',
        generation,
        chunks: chunks.length,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        stale: uniqueStale,
      };
      const pending = {
        ...active,
        state: 'pending',
        generations: [...uniqueStale, { generation, chunks: chunks.length }],
      };
      const cleanupPending = async () => {
        await tryDelete(targets);
        await tryDelete([ref + PENDING_SUFFIX]);
      };
      await invoke({ operation: 'set_many', items: [{ target: ref + PENDING_SUFFIX, secret: JSON.stringify(pending) }] });
      try {
        await invoke({
          operation: 'set_many',
          items: chunks.map((value, index) => ({ target: targets[index], secret: value })),
        });
      } catch (error) {
        await cleanupPending();
        throw error;
      }
      try {
        await invoke({ operation: 'set_many', items: [{ target: ref + META_SUFFIX, secret: JSON.stringify(active) }] });
      } catch (error) {
        await cleanupPending();
        throw error;
      }
      await tryDelete([ref + PENDING_SUFFIX]);
      if (uniqueStale.length && await tryDelete(entriesTargets(ref, uniqueStale))) {
        try {
          await invoke({
            operation: 'set_many',
            items: [{ target: ref + META_SUFFIX, secret: JSON.stringify({ ...active, stale: [] }) }],
          });
        } catch { /* the active credential is valid; stale generations remain tracked for retry */ }
      }
    },
    async get(ref) {
      if (!CREDENTIAL_REF.test(ref)) throw new Error('invalid credential reference');
      const meta = await readMeta(ref);
      if (!meta || meta.state === 'deleted' || meta.state === 'pending') return null;
      const targets = generationTargets(ref, meta.generation, meta.chunks);
      const result = await invoke({ operation: 'get_many', targets });
      return decodeChunks(targets.map((target) => result.values?.[target]), meta);
    },
    async delete(ref) {
      if (!CREDENTIAL_REF.test(ref)) throw new Error('invalid credential reference');
      let meta = await readMeta(ref);
      const pending = await readPending(ref);
      if (meta?.[STALE_OVERFLOW]) {
        if (!await tryDelete(entriesTargets(ref, meta.stale))) throw credentialError();
        meta = { ...meta, stale: [] };
      }
      if (!meta && !pending) {
        if (!await tryDelete(legacyTargets(ref))) throw credentialError();
        return;
      }
      let generations = [
        ...(meta?.state === 'active'
          ? [{ generation: meta.generation, chunks: meta.chunks }, ...meta.stale]
          : meta?.generations ?? []),
        ...(pending?.generations ?? []),
      ];
      generations = [...new Map(generations.map((entry) => [`${entry.generation}:${entry.chunks}`, entry])).values()];
      if (meta && (meta.state === 'active' || pending)) {
        const tombstone = JSON.stringify({ version: 2, state: 'deleted', generations });
        await invoke({ operation: 'set_many', items: [{ target: ref + META_SUFFIX, secret: tombstone }] });
      }
      if (!await tryDelete(entriesTargets(ref, generations))) throw credentialError();
      await tryDelete([ref + PENDING_SUFFIX, ref + META_SUFFIX]);
    },
  };
}
