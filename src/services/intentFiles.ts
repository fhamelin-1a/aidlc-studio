import * as vscode from 'vscode';
import * as path from 'path';
import { StateParser } from './stateParser';
import { parseQuestions } from './questionsParser';

/**
 * Read-only lookups in an intent's record folder
 * (`aidlc/spaces/<space>/intents/<intent>/`): questions files, stage folders
 * and the documents a stage wrote.
 */

/** Engine and machine-local folders that never hold stage documents. */
const SKIP_DIRS = new Set(['.aidlc-engine', 'audit', 'amadeus-telemetry', 'node_modules', '.git']);
/** Files in a stage folder that are not documents to review. */
const NOT_ARTIFACTS = /(-questions\.md|^memory\.md)$/;

export interface QuestionsFileInfo {
  uri: vscode.Uri;
  /** Path relative to the workspace root, with forward slashes. */
  relPath: string;
  /** Stage slug: the folder holding the file (`<phase>/<stage>/` or `construction/<unit>/<stage>/`). */
  stage: string;
  open: number;
  total: number;
  mtime: number;
}

export const toRel = (root: vscode.Uri, uri: vscode.Uri): string =>
  path.relative(root.fsPath, uri.fsPath).split(path.sep).join('/');

export async function readText(uri: vscode.Uri): Promise<string> {
  return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf-8');
}

async function readDir(dir: vscode.Uri): Promise<[string, vscode.FileType][]> {
  try {
    return await vscode.workspace.fs.readDirectory(dir);
  } catch {
    return [];
  }
}

/** Active intent folder, with Studio's own resolution (active-intent pointer, then newest). */
export async function activeIntentDir(root: vscode.Uri): Promise<vscode.Uri | undefined> {
  const stateUri = await new StateParser().findActiveState(root);
  return stateUri ? vscode.Uri.joinPath(stateUri, '..') : undefined;
}

export async function findQuestionFiles(dir: vscode.Uri, depth = 0): Promise<vscode.Uri[]> {
  if (depth > 6) {
    return [];
  }
  const found: vscode.Uri[] = [];
  for (const [name, type] of await readDir(dir)) {
    const child = vscode.Uri.joinPath(dir, name);
    if (type === vscode.FileType.Directory && !SKIP_DIRS.has(name)) {
      found.push(...(await findQuestionFiles(child, depth + 1)));
    } else if (type === vscode.FileType.File && name.endsWith('-questions.md')) {
      found.push(child);
    }
  }
  return found;
}

/** The intent's questions files with their open/total counts, newest first. */
export async function listQuestionFiles(
  root: vscode.Uri,
  dir: vscode.Uri,
  output?: vscode.OutputChannel
): Promise<QuestionsFileInfo[]> {
  const infos: QuestionsFileInfo[] = [];
  for (const uri of await findQuestionFiles(dir)) {
    try {
      const [text, stat] = await Promise.all([readText(uri), vscode.workspace.fs.stat(uri)]);
      const doc = parseQuestions(text);
      infos.push({
        uri,
        relPath: toRel(root, uri),
        stage: path.basename(path.dirname(uri.fsPath)),
        open: doc.openCount,
        total: doc.sections.length,
        mtime: stat.mtime,
      });
    } catch (e) {
      output?.appendLine(`[questions] cannot read ${uri.fsPath}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return infos.sort((a, b) => b.mtime - a.mtime);
}

/** Folders named after the stage: `<phase>/<stage>/` or `construction/<unit>/<stage>/`. */
export async function findStageDirs(dir: vscode.Uri, slug: string, depth = 0): Promise<vscode.Uri[]> {
  if (depth > 4) {
    return [];
  }
  const found: vscode.Uri[] = [];
  for (const [name, type] of await readDir(dir)) {
    if (type !== vscode.FileType.Directory || SKIP_DIRS.has(name) || name.startsWith('.')) {
      continue;
    }
    const child = vscode.Uri.joinPath(dir, name);
    if (name === slug) {
      found.push(child);
    } else {
      found.push(...(await findStageDirs(child, slug, depth + 1)));
    }
  }
  return found;
}

/** Documents a stage wrote (what its approval gate asks you to review). */
export async function findStageArtifacts(intentDir: vscode.Uri, slug: string): Promise<vscode.Uri[]> {
  const out: vscode.Uri[] = [];
  for (const stageDir of await findStageDirs(intentDir, slug)) {
    const entries = await readDir(stageDir);
    for (const [name, type] of entries.sort(([a], [b]) => a.localeCompare(b))) {
      if (type === vscode.FileType.File && !name.startsWith('.') && !NOT_ARTIFACTS.test(name)) {
        out.push(vscode.Uri.joinPath(stageDir, name));
      }
    }
  }
  return out;
}
