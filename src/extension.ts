import * as path from 'path';
import * as vscode from 'vscode';

type LibAddConfig = {
  autoAddEnabled: boolean;
  autoAddGlobs: string[];
  manualJars: string[];
};

type JavaReferencedLibraries =
  | string[]
  | { include?: string[]; exclude?: string[]; sources?: Record<string, string> };

const managedKeyPrefix = 'libadd.managedReferencedLibraries:';

function normalizeEntry(entry: string): string {
  return entry.replace(/\\/g, '/');
}

function dedupePreserveOrder(entries: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of entries) {
    const n = normalizeEntry(e);
    if (seen.has(n)) {
      continue;
    }
    seen.add(n);
    out.push(n);
  }
  return out;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function getFolderKey(folder: vscode.WorkspaceFolder): string {
  return folder.uri.toString();
}

function getManagedKey(folder: vscode.WorkspaceFolder): string {
  return `${managedKeyPrefix}${getFolderKey(folder)}`;
}

function toFolderRelativePath(folder: vscode.WorkspaceFolder, uri: vscode.Uri): string {
  const rel = path.relative(folder.uri.fsPath, uri.fsPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return normalizeEntry(uri.fsPath);
  }
  return normalizeEntry(rel);
}

function getLibAddConfig(folder: vscode.WorkspaceFolder): LibAddConfig {
  const cfg = vscode.workspace.getConfiguration('libadd', folder.uri);
  const autoAddEnabled = cfg.get<boolean>('autoAddEnabled') ?? false;
  const autoAddGlobs = cfg.get<string[]>('autoAddGlobs') ?? ['**/*.jar'];
  const manualJars = cfg.get<string[]>('manualJars') ?? [];
  return { autoAddEnabled, autoAddGlobs, manualJars };
}

async function findAutoJarPaths(folder: vscode.WorkspaceFolder, globs: string[]): Promise<string[]> {
  const found = new Set<string>();
  const exclude = '**/node_modules/**';
  for (const glob of globs) {
    if (!glob || typeof glob !== 'string') {
      continue;
    }
    const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, glob), exclude);
    for (const uri of uris) {
      found.add(toFolderRelativePath(folder, uri));
    }
  }
  return Array.from(found);
}

async function syncFolderLibraries(
  folder: vscode.WorkspaceFolder,
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel
): Promise<void> {
  const libCfg = getLibAddConfig(folder);
  const autoJarPaths = libCfg.autoAddEnabled ? await findAutoJarPaths(folder, libCfg.autoAddGlobs) : [];

  const desiredManaged = dedupePreserveOrder([
    ...autoJarPaths.map(normalizeEntry),
    ...libCfg.manualJars.map(normalizeEntry),
  ]).sort((a, b) => a.localeCompare(b));

  const javaCfg = vscode.workspace.getConfiguration('java');
  const inspected = javaCfg.inspect<JavaReferencedLibraries>('project.referencedLibraries');
  const rawCurrent = inspected?.workspaceValue ?? inspected?.globalValue ?? inspected?.defaultValue;

  let currentKind: 'array' | 'object' | 'unknown' = 'unknown';
  let includeRaw: string[] = [];
  let exclude: string[] | undefined;
  let sources: Record<string, string> | undefined;

  if (Array.isArray(rawCurrent)) {
    currentKind = 'array';
    includeRaw = rawCurrent.filter((e): e is string => typeof e === 'string');
  } else if (rawCurrent && typeof rawCurrent === 'object') {
    currentKind = 'object';
    const obj = rawCurrent as { include?: unknown; exclude?: unknown; sources?: unknown };
    if (Array.isArray(obj.include)) {
      includeRaw = obj.include.filter((e): e is string => typeof e === 'string');
    }
    if (Array.isArray(obj.exclude)) {
      exclude = obj.exclude.filter((e): e is string => typeof e === 'string');
    }
    if (obj.sources && typeof obj.sources === 'object' && !Array.isArray(obj.sources)) {
      const filtered: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.sources as Record<string, unknown>)) {
        if (typeof v === 'string') {
          filtered[k] = v;
        }
      }
      if (Object.keys(filtered).length > 0) {
        sources = filtered;
      }
    }
  }

  const currentInclude = includeRaw.map(normalizeEntry);

  const prevManaged = (context.workspaceState.get<string[]>(getManagedKey(folder)) ?? []).map(normalizeEntry);
  const prevSet = new Set(prevManaged);

  const baseInclude = currentInclude.filter((e) => !prevSet.has(normalizeEntry(e)));
  const nextInclude = dedupePreserveOrder([...baseInclude, ...desiredManaged]);

  const includeChanged = !arraysEqual(dedupePreserveOrder(currentInclude), nextInclude);
  const shouldConvertToObject = currentKind !== 'object' && (desiredManaged.length > 0 || prevManaged.length > 0);
  const shouldUpdate = includeChanged || shouldConvertToObject;

  output.appendLine(
    `[sync] ${folder.name}: autoAdd=${libCfg.autoAddEnabled} autoFound=${autoJarPaths.length} manual=${libCfg.manualJars.length} managed=${desiredManaged.length}`
  );
  output.appendLine(
    `[sync] ${folder.name}: referencedLibraries kind=${currentKind} include=${currentInclude.length} exclude=${exclude?.length ?? 0} sources=${sources ? Object.keys(sources).length : 0}`
  );

  if (shouldUpdate) {
    const nextValue: { include: string[]; exclude?: string[]; sources?: Record<string, string> } = {
      include: nextInclude,
    };
    if (exclude && exclude.length > 0) {
      nextValue.exclude = exclude;
    }
    if (sources && Object.keys(sources).length > 0) {
      nextValue.sources = sources;
    }

    try {
      await javaCfg.update('project.referencedLibraries', nextValue, vscode.ConfigurationTarget.Workspace);
      output.appendLine(`[sync] ${folder.name}: Updated java.project.referencedLibraries at workspace scope.`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      output.appendLine(`[sync] ${folder.name}: Workspace update failed (${msg}); trying workspace-folder scope.`);
      const javaCfgFolder = vscode.workspace.getConfiguration('java', folder.uri);
      await javaCfgFolder.update('project.referencedLibraries', nextValue, vscode.ConfigurationTarget.WorkspaceFolder);
    }

    try {
      await vscode.commands.executeCommand('java.projectConfiguration.update');
      output.appendLine(`[sync] ${folder.name}: Triggered java.projectConfiguration.update.`);
    } catch {
      output.appendLine(`[sync] ${folder.name}: java.projectConfiguration.update not available.`);
    }
  } else {
    output.appendLine(`[sync] ${folder.name}: No changes.`);
  }

  await context.workspaceState.update(getManagedKey(folder), desiredManaged);
}

function getFolderFromUri(uri: vscode.Uri | undefined): vscode.WorkspaceFolder | undefined {
  if (!uri) {
    return undefined;
  }
  return vscode.workspace.getWorkspaceFolder(uri);
}

async function addJarToManualList(jarUri: vscode.Uri, folder: vscode.WorkspaceFolder): Promise<string> {
  const relPath = toFolderRelativePath(folder, jarUri);
  const cfg = vscode.workspace.getConfiguration('libadd', folder.uri);
  const current = (cfg.get<string[]>('manualJars') ?? []).map(normalizeEntry);
  const next = dedupePreserveOrder([...current, normalizeEntry(relPath)]).sort((a, b) => a.localeCompare(b));
  await cfg.update('manualJars', next, vscode.ConfigurationTarget.WorkspaceFolder);
  return relPath;
}

async function removeJarFromManualList(jarUri: vscode.Uri, folder: vscode.WorkspaceFolder): Promise<string> {
  const relPath = normalizeEntry(toFolderRelativePath(folder, jarUri));
  const cfg = vscode.workspace.getConfiguration('libadd', folder.uri);
  const current = (cfg.get<string[]>('manualJars') ?? []).map(normalizeEntry);
  const next = current.filter((p) => normalizeEntry(p) !== relPath);
  await cfg.update('manualJars', next, vscode.ConfigurationTarget.WorkspaceFolder);
  return relPath;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('LibAdd');
  context.subscriptions.push(output);

  const syncTimers = new Map<string, NodeJS.Timeout>();
  const runningSync = new Map<string, Promise<void>>();
  const resyncRequested = new Set<string>();
  const watchers = new Map<string, vscode.FileSystemWatcher>();

  const scheduleSync = (folder: vscode.WorkspaceFolder, delayMs = 300): void => {
    const key = getFolderKey(folder);
    const existing = syncTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const t = setTimeout(() => {
      syncTimers.delete(key);
      void runSync(folder);
    }, delayMs);
    syncTimers.set(key, t);
  };

  const runSync = async (folder: vscode.WorkspaceFolder): Promise<void> => {
    const key = getFolderKey(folder);
    const existing = runningSync.get(key);
    if (existing) {
      resyncRequested.add(key);
      return existing;
    }

    const p = (async () => {
      await syncFolderLibraries(folder, context, output);
    })()
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        output.appendLine(`[sync] Failed for ${folder.name}: ${msg}`);
        void vscode.window.showErrorMessage('LibAdd: Failed to sync libraries. See Output -> LibAdd for details.');
      })
      .finally(() => {
        runningSync.delete(key);
        if (resyncRequested.has(key)) {
          resyncRequested.delete(key);
          scheduleSync(folder, 0);
        }
      });

    runningSync.set(key, p);
    return p;
  };

  const ensureFolderWatcher = (folder: vscode.WorkspaceFolder): void => {
    const key = getFolderKey(folder);
    if (watchers.has(key)) {
      return;
    }

    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*.jar'));
    watchers.set(key, watcher);

    const maybeSync = (): void => {
      const cfg = getLibAddConfig(folder);
      const hadManaged = (context.workspaceState.get<string[]>(getManagedKey(folder)) ?? []).length > 0;
      if (cfg.autoAddEnabled || cfg.manualJars.length > 0 || hadManaged) {
        scheduleSync(folder);
      }
    };

    watcher.onDidCreate(maybeSync, undefined, context.subscriptions);
    watcher.onDidDelete(maybeSync, undefined, context.subscriptions);
    watcher.onDidChange(maybeSync, undefined, context.subscriptions);

    context.subscriptions.push(watcher);
  };

  const init = (): void => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const folder of folders) {
      ensureFolderWatcher(folder);
      scheduleSync(folder, 0);
    }
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders((e) => {
      for (const removed of e.removed) {
        const key = getFolderKey(removed);
        const w = watchers.get(key);
        if (w) {
          w.dispose();
          watchers.delete(key);
        }
      }
      for (const added of e.added) {
        ensureFolderWatcher(added);
        scheduleSync(added, 0);
      }
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      for (const folder of folders) {
        if (
          e.affectsConfiguration('libadd.autoAddEnabled', folder.uri) ||
          e.affectsConfiguration('libadd.autoAddGlobs', folder.uri) ||
          e.affectsConfiguration('libadd.manualJars', folder.uri)
        ) {
          scheduleSync(folder);
        }
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('libadd.syncLibraries', async () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      for (const folder of folders) {
        await runSync(folder);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('libadd.addJarToLibraries', async (uri: vscode.Uri | undefined) => {
      const folder = getFolderFromUri(uri);
      if (!uri || !folder) {
        void vscode.window.showWarningMessage('LibAdd: Select a JAR inside the workspace.');
        return;
      }

      const addedPath = await addJarToManualList(uri, folder);
      scheduleSync(folder, 0);
      void vscode.window.showInformationMessage(`LibAdd: Added ${addedPath}`);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('libadd.removeJarFromLibraries', async (uri: vscode.Uri | undefined) => {
      const folder = getFolderFromUri(uri);
      if (!uri || !folder) {
        void vscode.window.showWarningMessage('LibAdd: Select a JAR inside the workspace.');
        return;
      }

      const removedPath = await removeJarFromManualList(uri, folder);
      scheduleSync(folder, 0);

      const cfg = getLibAddConfig(folder);
      if (cfg.autoAddEnabled) {
        void vscode.window.showInformationMessage(
          `LibAdd: Removed ${removedPath} from manual list. Auto-add is enabled, so it may still be included.`
        );
        return;
      }

      void vscode.window.showInformationMessage(`LibAdd: Removed ${removedPath}`);
    })
  );

  init();
}

export function deactivate(): void {
  return;
}
