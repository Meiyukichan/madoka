export declare const EXE_NAME: string

export interface EnsureDesktopResult {
  ok: boolean
  action: 'copied' | 'skipped-exists' | 'skipped-nosource' | 'failed'
  path?: string
  message: string
}

export declare function ensureDesktopExe(options: {
  source: string
  desktopCandidates?: string[]
}): EnsureDesktopResult
