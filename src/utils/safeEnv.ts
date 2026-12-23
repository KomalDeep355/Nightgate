import * as path from 'path';

export const DEFAULT_TARGET_REPO_PATH = 'D:\\Projects\\target-app';

export function getNpmCliPath(): string {
  return process.env.npm_execpath ||
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
}

export function getSafeEnv(): NodeJS.ProcessEnv {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const fixedWindowsPath = [
    'C:\\Program Files\\Git\\cmd',
    'C:\\Program Files\\Git\\bin',
    'D:\\DevTools\\tirion',
    'D:\\DevTools\\npm-global'
  ];
  const defaultPath = process.platform === 'win32'
    ? [...fixedWindowsPath, path.join(systemRoot, 'System32'), path.join(systemRoot, 'System32', 'Wbem'), path.dirname(process.execPath)].join(path.delimiter)
    : `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;

  const sanitizedEnv: NodeJS.ProcessEnv = {};
  const allowedEnvironmentKeys = [
    'Path', 'PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT',
    'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
    'APPDATA', 'LOCALAPPDATA', 'CI',
    'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENAI_API_KEY'
  ];

  for (const key of allowedEnvironmentKeys) {
    const value = process.env[key] ?? process.env[key.toUpperCase()] ?? process.env[key.toLowerCase()];
    if (value !== undefined) {
      sanitizedEnv[key] = value;
    }
  }
  const inheritedPath = sanitizedEnv['PATH'] || sanitizedEnv['Path'] || defaultPath;
  const pathEntries = inheritedPath.split(path.delimiter);
  const missingWindowsPaths = process.platform === 'win32'
    ? fixedWindowsPath.filter(fixedPath =>
      !pathEntries.some(entry => entry.toLowerCase() === fixedPath.toLowerCase())
    )
    : [];
  sanitizedEnv['PATH'] = [...missingWindowsPaths, inheritedPath].join(path.delimiter);
  delete sanitizedEnv['Path'];
  sanitizedEnv['SystemRoot'] = systemRoot;
  sanitizedEnv['WINDIR'] = process.env.WINDIR || systemRoot;
  return sanitizedEnv;
}
