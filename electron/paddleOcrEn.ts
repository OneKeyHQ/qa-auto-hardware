import { app } from 'electron';
import { ChildProcessWithoutNullStreams, execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';

export type PaddleOcrLayoutHint =
  | 'mnemonic'
  | 'verify-options'
  | 'verify-number'
  | 'generic'
  | 'screen-scan';

export interface PaddleOcrEnRequest {
  imageDataUrl: string;
  layoutHint?: PaddleOcrLayoutHint;
  expectedWordCount?: number;
  recVariantCount?: number;
  /** Closed wordlist of the current flow (BIP39 vs SLIP39 — never mixed). */
  wordlistHint?: 'bip39' | 'slip39';
}

export interface PaddleOcrBox {
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PaddleOcrEnResult {
  text: string;
  confidence: number;
  backend: 'PP-OCRv6_small_rec_onnx' | 'PP-OCRv6_medium_rec_onnx' | string;
  elapsedMs: number;
  mode?: string;
  model?: string;
  boxes?: PaddleOcrBox[];
}

export interface PaddleOcrEnHealthStatus {
  ready: boolean;
  pythonBin: string;
  pythonVersion?: string;
  scriptPath?: string;
  missingDependencies: string[];
  missingModels: string[];
  message: string;
  checkedAt: string;
}

const execFileAsync = promisify(execFile);
const HEALTH_CACHE_TTL_MS = 30 * 1000;
const OCR_REQUEST_TIMEOUT_MS = (() => {
  const raw = Number(process.env.QA_AUTO_HW_OCR_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 3000 && raw <= 120000) {
    return Math.round(raw);
  }
  return 20 * 1000;
})();
const OCR_BOOT_TIMEOUT_MS = 25 * 1000;

const REQUIRED_PYTHON_MODULES = [
  'onnxruntime',
  'cv2',
  'PIL',
  'yaml',
  'numpy',
] as const;

const REQUIRED_MODEL_GROUPS = [
  {
    role: 'rec',
    candidateNames: ['PP-OCRv6_small_rec_onnx', 'PP-OCRv6_medium_rec_onnx'],
    envKeys: [
      'QA_AUTO_HW_OCR_MODEL_DIR',
      'QA_AUTO_HW_EN_OCR_MODEL_DIR',
      'QA_AUTO_HW_OCR_MULTI_REC_MODEL_DIR',
    ],
  },
  {
    role: 'det',
    candidateNames: ['PP-OCRv6_small_det_onnx', 'PP-OCRv6_medium_det_onnx'],
    envKeys: ['QA_AUTO_HW_OCR_DET_MODEL_DIR'],
  },
] as const;

const REQUIRED_MODEL_FILES = ['inference.onnx', 'inference.yml'] as const;

let cachedHealthStatus: { expiresAt: number; value: PaddleOcrEnHealthStatus } | null = null;

function isGitLfsPointerFile(filePath: string): boolean {
  try {
    const header = fs.readFileSync(filePath, 'utf8').slice(0, 128);
    return header.startsWith('version https://git-lfs.github.com/spec/v1');
  } catch {
    return false;
  }
}

function resolvePythonBin(): string {
  if (process.env.QA_AUTO_HW_PYTHON_BIN) {
    return process.env.QA_AUTO_HW_PYTHON_BIN;
  }
  // In dev mode, prefer the project-local venv created by scripts/setup_ocr.sh
  const venvCandidates = [
    path.join(app.getAppPath(), 'scripts', '.venv', 'bin', 'python'),
    path.join(process.cwd(), 'scripts', '.venv', 'bin', 'python'),
    path.join(__dirname, '..', 'scripts', '.venv', 'bin', 'python'),
  ];
  for (const candidate of venvCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'python3';
}

function resolveInferScriptPath(): string {
  const candidates = [
    path.join(app.getAppPath(), 'scripts', 'paddleocr_en_infer.py'),
    path.join(process.cwd(), 'scripts', 'paddleocr_en_infer.py'),
    path.join(__dirname, '..', 'scripts', 'paddleocr_en_infer.py'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `paddleocr_en_infer.py not found. Checked: ${candidates.join(', ')}`
  );
}

function resolveProjectRootCandidates(): string[] {
  return [
    app.getAppPath(),
    process.cwd(),
    path.join(__dirname, '..'),
  ];
}

function resolveModelDir(
  candidateNames: readonly string[],
  envKeys: readonly string[]
): { name: string; dir: string } | null {
  for (const envKey of envKeys) {
    const value = (process.env[envKey] || '').trim();
    if (value) {
      const resolved = path.resolve(value);
      return fs.existsSync(resolved) ? { name: path.basename(resolved), dir: resolved } : null;
    }
  }

  for (const defaultName of candidateNames) {
    for (const root of resolveProjectRootCandidates()) {
      const candidate = path.join(root, 'models', 'paddle_ocr', defaultName);
      if (fs.existsSync(candidate)) {
        return { name: defaultName, dir: candidate };
      }
    }
  }

  return null;
}

async function probePythonEnvironment(
  pythonBin: string
): Promise<{ pythonVersion?: string; missingDependencies: string[]; error?: string }> {
  const env = { ...process.env };
  delete env.HTTP_PROXY;
  delete env.HTTPS_PROXY;
  delete env.ALL_PROXY;
  delete env.http_proxy;
  delete env.https_proxy;
  delete env.all_proxy;

  const command = [
    'import importlib.util, json, sys',
    `modules = ${JSON.stringify(REQUIRED_PYTHON_MODULES)}`,
    'missing = [name for name in modules if importlib.util.find_spec(name) is None]',
    "print(json.dumps({'pythonVersion': sys.version.split()[0], 'missingDependencies': missing}))",
  ].join('; ');

  try {
    const { stdout } = await execFileAsync(pythonBin, ['-c', command], {
      env,
      timeout: 15 * 1000,
      maxBuffer: 256 * 1024,
    });
    const parsed = JSON.parse(stdout.trim()) as {
      pythonVersion?: string;
      missingDependencies?: string[];
    };
    return {
      pythonVersion: parsed.pythonVersion,
      missingDependencies: Array.isArray(parsed.missingDependencies)
        ? parsed.missingDependencies
        : [],
    };
  } catch (error) {
    return {
      missingDependencies: [...REQUIRED_PYTHON_MODULES],
      error: error instanceof Error ? error.message : 'Unknown python probe error',
    };
  }
}

function collectMissingModels(): string[] {
  const missingModels: string[] = [];

  for (const group of REQUIRED_MODEL_GROUPS) {
    const resolved = resolveModelDir(group.candidateNames, group.envKeys);
    if (!resolved) {
      missingModels.push(`${group.candidateNames.join(' / ')}: directory not found`);
      continue;
    }

    for (const fileName of REQUIRED_MODEL_FILES) {
      const filePath = path.join(resolved.dir, fileName);
      if (!fs.existsSync(filePath)) {
        missingModels.push(`${resolved.name}: missing ${fileName}`);
      } else if (isGitLfsPointerFile(filePath)) {
        missingModels.push(`${resolved.name}: ${fileName} is a Git LFS pointer, not a real model file`);
      }
    }
  }

  return missingModels;
}

function parseBoxes(raw: unknown): PaddleOcrBox[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const boxes: PaddleOcrBox[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.text !== 'string') continue;
    boxes.push({
      text: candidate.text,
      confidence: typeof candidate.confidence === 'number' ? candidate.confidence : 0,
      x: typeof candidate.x === 'number' ? candidate.x : 0,
      y: typeof candidate.y === 'number' ? candidate.y : 0,
      w: typeof candidate.w === 'number' ? candidate.w : 0,
      h: typeof candidate.h === 'number' ? candidate.h : 0,
    });
  }
  return boxes;
}

export async function getPaddleOcrEnHealth(
  forceRefresh = false
): Promise<PaddleOcrEnHealthStatus> {
  if (!forceRefresh && cachedHealthStatus && cachedHealthStatus.expiresAt > Date.now()) {
    return cachedHealthStatus.value;
  }

  const pythonBin = resolvePythonBin();
  let scriptPath: string | undefined;
  let message = 'OCR ready';

  try {
    scriptPath = resolveInferScriptPath();
  } catch (error) {
    message = error instanceof Error ? error.message : 'paddleocr_en_infer.py not found';
  }

  const pythonProbe = await probePythonEnvironment(pythonBin);
  const missingDependencies = [...pythonProbe.missingDependencies];
  const missingModels = collectMissingModels();

  if (pythonProbe.error) {
    message = pythonProbe.error;
  } else if (missingDependencies.length > 0) {
    message = `Python dependencies missing: ${missingDependencies.join(', ')}`;
  } else if (missingModels.length > 0) {
    message = `OCR models missing: ${missingModels.join(', ')}`;
  } else if (!scriptPath) {
    message = 'OCR infer script not found';
  }

  const value: PaddleOcrEnHealthStatus = {
    ready: Boolean(scriptPath) && missingDependencies.length === 0 && missingModels.length === 0,
    pythonBin,
    pythonVersion: pythonProbe.pythonVersion,
    scriptPath,
    missingDependencies,
    missingModels,
    message,
    checkedAt: new Date().toISOString(),
  };

  cachedHealthStatus = {
    value,
    expiresAt: Date.now() + HEALTH_CACHE_TTL_MS,
  };

  return value;
}

export async function runPaddleOcrEn(
  request: PaddleOcrEnRequest
): Promise<PaddleOcrEnResult> {
  return daemon.send(request);
}

interface PendingRequest {
  resolve: (value: PaddleOcrEnResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class PaddleOcrEnDaemon {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private stdoutBuffer = '';
  private stderrBuffer = '';

  async send(request: PaddleOcrEnRequest): Promise<PaddleOcrEnResult> {
    await this.ensureStarted();

    const activeChild = this.child;
    if (!activeChild) {
      throw new Error('PP-OCRv6 daemon is not running');
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        const timeoutError = new Error(
          `PP-OCRv6 request timed out after ${Math.round(OCR_REQUEST_TIMEOUT_MS / 1000)}s; restarting OCR daemon`
        );
        console.warn(`[paddleOcrEn] ${timeoutError.message}`);
        reject(timeoutError);
        // Kill the wedged subprocess so subsequent requests can spin up a fresh daemon instead of piling up on stdin.
        this.resetStalledProcess(activeChild, timeoutError);
      }, OCR_REQUEST_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timer });
      const line = JSON.stringify({ id, ...request });
      try {
        activeChild.stdin.write(`${line}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        const writeError = err instanceof Error ? err : new Error(String(err));
        reject(new Error(`Failed to write to PP-OCRv6 daemon stdin: ${writeError.message}`));
        this.resetStalledProcess(activeChild, writeError);
      }
    });
  }

  stop(): void {
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
    this.startPromise = null;
    this.stdoutBuffer = '';
    this.rejectAllPending(new Error('PP-OCRv6 daemon stopped'));
  }

  private resetStalledProcess(targetChild: ChildProcessWithoutNullStreams, reason: Error): void {
    if (this.child === targetChild) {
      this.child = null;
      this.startPromise = null;
      this.stdoutBuffer = '';
      this.rejectAllPending(reason);
    }
    try {
      targetChild.kill('SIGKILL');
    } catch {
      // ignore already exited child
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.child) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const pythonBin = resolvePythonBin();
    const scriptPath = resolveInferScriptPath();

    this.startPromise = new Promise((resolve, reject) => {
      const env = { ...process.env };
      env.PYTHONUNBUFFERED = '1';
      env.QA_AUTO_HW_OCR_MAX_IMAGE_SIDE = env.QA_AUTO_HW_OCR_MAX_IMAGE_SIDE || '1280';
      env.QA_AUTO_HW_OCR_CPU_THREADS = env.QA_AUTO_HW_OCR_CPU_THREADS || '4';
      env.PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK =
        env.PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK || 'True';
      env.MPLCONFIGDIR = env.MPLCONFIGDIR || '/tmp/matplotlib-qa-auto-hw';

      // Avoid inheriting dead local proxy settings from shell/IDE.
      delete env.HTTP_PROXY;
      delete env.HTTPS_PROXY;
      delete env.ALL_PROXY;
      delete env.http_proxy;
      delete env.https_proxy;
      delete env.all_proxy;

      const child = spawn(pythonBin, [scriptPath, '--server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
      this.child = child;
      this.stderrBuffer = '';
      this.stdoutBuffer = '';
      let isReady = false;

      const bootTimeout = setTimeout(() => {
        if (isReady) return;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        if (this.child === child) {
          this.child = null;
        }
        reject(new Error(`Timed out after ${OCR_BOOT_TIMEOUT_MS / 1000}s while starting PP-OCRv6 daemon`));
      }, OCR_BOOT_TIMEOUT_MS);

      child.stdout.on('data', (chunk: Buffer) => {
        if (this.child !== child) return;
        this.stdoutBuffer += chunk.toString();
        this.consumeStdoutLines({
          onReady: () => {
            if (isReady) return;
            isReady = true;
            clearTimeout(bootTimeout);
            resolve();
          },
        });
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        this.stderrBuffer += text;
        if (this.stderrBuffer.length > 8 * 1024) {
          this.stderrBuffer = this.stderrBuffer.slice(-8 * 1024);
        }
      });

      child.on('error', (err) => {
        clearTimeout(bootTimeout);
        if (this.child === child) {
          this.child = null;
        }
        reject(new Error(`Failed to start PP-OCRv6 daemon: ${err.message}`));
      });

      child.on('close', (code) => {
        clearTimeout(bootTimeout);
        const reason = `PP-OCRv6 daemon exited with code ${code}. stderr: ${this.stderrBuffer.trim() || '(empty)'}`;
        if (this.child === child) {
          this.child = null;
          this.startPromise = null;
          this.rejectAllPending(new Error(reason));
        }
        if (!isReady) {
          reject(new Error(reason));
        }
      });
    }).finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  private consumeStdoutLines(options?: { onReady?: () => void }): void {
    let idx: number;
    while ((idx = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, idx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
      if (!line) continue;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (parsed.type === 'ready') {
        console.log(
          `[paddleOcrEn] OCR server ready (version=${
            typeof parsed.scriptVersion === 'string' ? parsed.scriptVersion : 'pre-versioning'
          }, rec=${typeof parsed.recModel === 'string' ? parsed.recModel : 'unknown'}, det=${
            typeof parsed.detModel === 'string' ? parsed.detModel : 'none'
          })`
        );
        options?.onReady?.();
        continue;
      }

      const id = typeof parsed.id === 'number' ? parsed.id : null;
      if (!id) continue;

      const pending = this.pending.get(id);
      if (!pending) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);

      if (parsed.ok === false) {
        const errorText =
          typeof parsed.error === 'string'
            ? parsed.error
            : 'Unknown PP-OCRv6 daemon error';
        pending.reject(new Error(errorText));
        continue;
      }

      const modelName = typeof parsed.model === 'string' ? parsed.model : 'PP-OCRv6_small_rec_onnx';
      pending.resolve({
        text: typeof parsed.text === 'string' ? parsed.text : '',
        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0,
        backend: modelName,
        elapsedMs: typeof parsed.elapsedMs === 'number' ? parsed.elapsedMs : 0,
        mode: typeof parsed.mode === 'string' ? parsed.mode : undefined,
        model: modelName,
        boxes: parseBoxes(parsed.boxes),
      });
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

const daemon = new PaddleOcrEnDaemon();

export function stopPaddleOcrEnDaemon(): void {
  daemon.stop();
}
