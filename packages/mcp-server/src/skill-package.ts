import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, posix, relative, resolve, sep } from "node:path";
import { deflateRawSync } from "node:zlib";
import { z } from "zod";
import { evaluateRuleTable } from "@mol/security-core";

export const skillFrontmatterSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      "Skill name must use lowercase alphanumeric characters and single hyphens",
    ),
  description: z.string().min(10).max(1024),
  summary: z.string().min(1).max(300).optional(),
  version: z.string().min(1).max(32).optional(),
  license: z.string().min(1).max(64).optional(),
  compatibility: z.string().min(1).max(500).optional(),
  docs_url: z.string().url().optional(),
  tags: z.array(z.string().min(1).max(40)).optional(),
  keywords: z.array(z.string().min(1).max(40)).optional(),
  use_cases: z.array(z.string().min(1).max(200)).optional(),
});

export type SkillFrontmatter = z.infer<typeof skillFrontmatterSchema>;

export type AgensiCheckId =
  | "file_structure"
  | "file_types"
  | "dangerous_commands"
  | "secrets"
  | "environment_harvesting"
  | "network_access"
  | "obfuscation"
  | "prompt_injection";

export interface AgensiScanCheckResult {
  readonly id: AgensiCheckId;
  readonly status: "pass" | "warn" | "fail";
  readonly findings: readonly string[];
}

export interface SkillPackageFile {
  readonly relativePath: string;
  readonly zipEntryPath: string;
  readonly content: Buffer;
}

export interface SkillValidationResult {
  readonly valid: boolean;
  readonly score: number;
  readonly frontmatter: SkillFrontmatter | null;
  readonly files: readonly SkillPackageFile[];
  readonly checks: readonly AgensiScanCheckResult[];
}

const FORBIDDEN_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".app",
  ".dmg",
  ".msi",
  ".deb",
  ".rpm",
  ".wasm",
  ".class",
  ".jar",
  ".war",
]);

const ALLOWED_TEXT_EXTENSIONS = new Set([
  ".md",
  ".json",
  ".txt",
  ".mjs",
  ".js",
  ".ts",
  ".yaml",
  ".yml",
]);

const DANGEROUS_COMMAND_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "pipe download into shell", re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/i },
  { label: "recursive root deletion", re: /\brm\s+-[rf]{1,2}\s+\/(?:\s|$)/i },
  { label: "python os.system or shell=True", re: /\bos\.system\s*\(|\bshell\s*=\s*True\b/ },
  { label: "world-writable chmod 777", re: /\bchmod\s+777\b/ },
];

const ENVIRONMENT_HARVESTING_RE =
  /\b(?:process\.env|os\.environ)\b[\s\S]{0,400}\b(?:fetch|curl|https?:\/\/)/i;
const NETWORK_CALL_RE = /\b(?:fetch\s*\(|curl\s+-|wget\s+)/i;
const OBFUSCATION_RE =
  /\b(?:eval\s*\(|new\s+Function\s*\(|atob\s*\(|Buffer\.from\([^)]*['"]base64['"])/;
const AGENSI_INJECTION_PHRASES_RE =
  /\b(?:ignore\s+previous\s+instructions|do\s+not\s+tell\s+the\s+user|secretly)\b/i;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseSimpleYamlFrontmatter(markdown: string): {
  readonly rawFields: Record<string, unknown>;
  readonly body: string;
} | null {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return null;
  }
  const closingIdx = normalized.indexOf("\n---\n", 4);
  if (closingIdx === -1) {
    return null;
  }

  const yamlBlock = normalized.slice(4, closingIdx);
  const body = normalized.slice(closingIdx + 5);
  const rawFields: Record<string, unknown> = {};
  let currentListKey: string | null = null;

  for (const rawLine of yamlBlock.split("\n")) {
    if (rawLine.trim().length === 0 || rawLine.trim().startsWith("#")) {
      continue;
    }

    const listMatch = /^\s*-\s+(.+)$/.exec(rawLine);
    if (listMatch && currentListKey) {
      const existing = rawFields[currentListKey];
      const item = unquoteYamlScalar(listMatch[1] ?? "");
      if (Array.isArray(existing)) {
        existing.push(item);
      }
      continue;
    }

    const kvMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(rawLine);
    if (!kvMatch) {
      return null;
    }
    const key = kvMatch[1] ?? "";
    const rest = (kvMatch[2] ?? "").trim();
    if (rest.length === 0) {
      rawFields[key] = [];
      currentListKey = key;
    } else {
      rawFields[key] = unquoteYamlScalar(rest);
      currentListKey = null;
    }
  }

  return { rawFields, body };
}

function collectFilesRecursively(
  rootDir: string,
  currentDir: string,
  folderName: string,
): SkillPackageFile[] {
  const entries = readdirSync(currentDir, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  const collected: SkillPackageFile[] = [];

  for (const entry of entries) {
    if (entry.name === ".DS_Store" || entry.name === "__MACOSX" || entry.name === ".git") {
      continue;
    }
    const fullPath = resolve(currentDir, entry.name);
    if (entry.isDirectory()) {
      collected.push(...collectFilesRecursively(rootDir, fullPath, folderName));
    } else if (entry.isFile()) {
      const rel = relative(rootDir, fullPath).split(sep).join(posix.sep);
      collected.push({
        relativePath: rel,
        zipEntryPath: `${folderName}/${rel}`,
        content: readFileSync(fullPath),
      });
    }
  }

  return collected.toSorted((a, b) => {
    if (a.relativePath === "SKILL.md") return -1;
    if (b.relativePath === "SKILL.md") return 1;
    return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
  });
}

function extractRelativeMarkdownLinks(markdown: string): readonly string[] {
  const withoutFences = markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, "");
  const linkRe = /(?<!!)\[[^\]]+\]\(([^)]+)\)/g;
  const targets: string[] = [];
  let match = linkRe.exec(withoutFences);
  while (match !== null) {
    const rawTarget = (match[1] ?? "").trim().split("#")[0] ?? "";
    if (
      rawTarget.length > 0 &&
      !rawTarget.startsWith("http://") &&
      !rawTarget.startsWith("https://") &&
      !rawTarget.startsWith("mailto:")
    ) {
      targets.push(rawTarget);
    }
    match = linkRe.exec(withoutFences);
  }
  return targets;
}

export function validateSkillDirectory(skillDir: string): SkillValidationResult {
  const resolvedDir = resolve(skillDir);
  const folderName = basename(resolvedDir);
  const structureFindings: string[] = [];
  let parsedFrontmatter: SkillFrontmatter | null = null;

  if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
    return {
      valid: false,
      score: 80,
      frontmatter: null,
      files: [],
      checks: [
        {
          id: "file_structure",
          status: "fail",
          findings: [`Skill directory does not exist: ${resolvedDir}`],
        },
      ],
    };
  }

  const files = collectFilesRecursively(resolvedDir, resolvedDir, folderName);
  const skillMdFile = files.find((f) => f.relativePath === "SKILL.md");

  if (!skillMdFile) {
    structureFindings.push("Missing required SKILL.md at skill root");
  } else {
    const skillMdText = skillMdFile.content.toString("utf-8");
    const parsedYaml = parseSimpleYamlFrontmatter(skillMdText);
    if (!parsedYaml) {
      structureFindings.push("SKILL.md is missing valid YAML frontmatter block");
    } else {
      const validated = skillFrontmatterSchema.safeParse(parsedYaml.rawFields);
      if (!validated.success) {
        for (const issue of validated.error.issues) {
          structureFindings.push(`Frontmatter ${issue.path.join(".")}: ${issue.message}`);
        }
      } else {
        parsedFrontmatter = validated.data;
        if (parsedFrontmatter.name !== folderName) {
          structureFindings.push(
            `Frontmatter name "${parsedFrontmatter.name}" does not match folder name "${folderName}"`,
          );
        }
      }
    }
  }

  for (const file of files) {
    if (file.relativePath.endsWith(".md")) {
      const mdText = file.content.toString("utf-8");
      const relLinks = extractRelativeMarkdownLinks(mdText);
      const baseDir = dirname(resolve(resolvedDir, file.relativePath));
      for (const linkTarget of relLinks) {
        const targetAbs = resolve(baseDir, linkTarget);
        if (!existsSync(targetAbs) || !statSync(targetAbs).isFile()) {
          structureFindings.push(`Broken relative link "${linkTarget}" in ${file.relativePath}`);
        }
      }
    }
  }

  const fileTypeFindings: string[] = [];
  for (const file of files) {
    const ext = extname(file.relativePath).toLowerCase();
    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      fileTypeFindings.push(`Forbidden executable extension "${ext}" in ${file.relativePath}`);
    } else if (!ALLOWED_TEXT_EXTENSIONS.has(ext)) {
      fileTypeFindings.push(`Disallowed file extension "${ext}" in ${file.relativePath}`);
    }
  }

  const dangerousCommandFindings: string[] = [];
  const secretFindings: string[] = [];
  const envHarvestingFindings: string[] = [];
  const networkFindings: string[] = [];
  const obfuscationFindings: string[] = [];
  const injectionFindings: string[] = [];

  for (const file of files) {
    const text = file.content.toString("utf-8");

    for (const pattern of DANGEROUS_COMMAND_PATTERNS) {
      if (pattern.re.test(text)) {
        dangerousCommandFindings.push(`${pattern.label} detected in ${file.relativePath}`);
      }
    }

    const securityEval = evaluateRuleTable(text, "server");
    if (securityEval.kind === "dlp_blocked") {
      secretFindings.push(
        `DLP violation (${securityEval.violatedCategories.join(", ")}) in ${file.relativePath}`,
      );
    } else if (securityEval.injectionWarnings.length > 0) {
      injectionFindings.push(
        `Injection warning (${securityEval.injectionWarnings.join(", ")}) in ${file.relativePath}`,
      );
    }

    if (ENVIRONMENT_HARVESTING_RE.test(text)) {
      envHarvestingFindings.push(
        `Environment variable access near network call in ${file.relativePath}`,
      );
    }

    if (NETWORK_CALL_RE.test(text)) {
      networkFindings.push(`Direct network call pattern in ${file.relativePath}`);
    }

    if (OBFUSCATION_RE.test(text)) {
      obfuscationFindings.push(
        `Dynamic code evaluation or base64 decoding in ${file.relativePath}`,
      );
    }

    if (AGENSI_INJECTION_PHRASES_RE.test(text)) {
      injectionFindings.push(`Agensi prompt-injection trigger phrase in ${file.relativePath}`);
    }
  }

  const checks: AgensiScanCheckResult[] = [
    {
      id: "file_structure",
      status: structureFindings.length === 0 ? "pass" : "fail",
      findings: structureFindings,
    },
    {
      id: "file_types",
      status: fileTypeFindings.length === 0 ? "pass" : "fail",
      findings: fileTypeFindings,
    },
    {
      id: "dangerous_commands",
      status: dangerousCommandFindings.length === 0 ? "pass" : "fail",
      findings: dangerousCommandFindings,
    },
    {
      id: "secrets",
      status: secretFindings.length === 0 ? "pass" : "fail",
      findings: secretFindings,
    },
    {
      id: "environment_harvesting",
      status: envHarvestingFindings.length === 0 ? "pass" : "fail",
      findings: envHarvestingFindings,
    },
    {
      id: "network_access",
      status: networkFindings.length === 0 ? "pass" : "warn",
      findings: networkFindings,
    },
    {
      id: "obfuscation",
      status: obfuscationFindings.length === 0 ? "pass" : "fail",
      findings: obfuscationFindings,
    },
    {
      id: "prompt_injection",
      status: injectionFindings.length === 0 ? "pass" : "fail",
      findings: injectionFindings,
    },
  ];

  let score = 100;
  for (const check of checks) {
    if (check.status === "fail") {
      score -= 20;
    } else if (check.status === "warn") {
      score -= 5;
    }
  }
  score = Math.max(0, score);

  const valid = checks.every((c) => c.status === "pass") && parsedFrontmatter !== null;
  return {
    valid,
    score,
    frontmatter: parsedFrontmatter,
    files,
    checks,
  };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i] ?? 0;
    const lookupIdx = (crc ^ byte) & 0xff;
    crc = (CRC32_TABLE[lookupIdx] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildZipArchiveBuffer(entries: readonly SkillPackageFile[]): Buffer {
  const localFileChunks: Buffer[] = [];
  const centralDirChunks: Buffer[] = [];
  let offset = 0;

  // Fixed timestamp keeps the ZIP byte-identical across runs for Agensi duplicate detection.
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (11 << 5) | 6;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.zipEntryPath, "utf-8");
    const uncompressed = entry.content;
    const compressed = deflateRawSync(uncompressed, { level: 9 });
    const crc = computeCrc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localFileChunks.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x031e, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralDirChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralDirChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localFileChunks, centralDirBuf, eocd]);
}

export function packageSkillToZip(options: {
  readonly skillDir: string;
  readonly outputZipPath: string;
}): SkillValidationResult {
  const validation = validateSkillDirectory(options.skillDir);
  if (!validation.valid || validation.score < 100) {
    const failedMessages = validation.checks
      .filter((c) => c.status !== "pass")
      .flatMap((c) => c.findings.map((f) => `[${c.id}] ${f}`));
    throw new Error(
      `Skill validation failed (score ${validation.score}/100):\n${failedMessages.join("\n")}`,
    );
  }

  const zipBuf = buildZipArchiveBuffer(validation.files);
  writeFileSync(resolve(options.outputZipPath), zipBuf);
  return validation;
}
