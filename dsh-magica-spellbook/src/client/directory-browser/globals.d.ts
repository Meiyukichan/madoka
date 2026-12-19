/** Shape of CSS Modules (this package does not pull in bundler types, so it ships a minimal declaration). */
declare module '*.module.css' {
  const classes: Record<string, string>
  export default classes
}

/** Boot info injected by the shell (the directory picker only uses the part needed for platform inference). */
interface Window {
  __DSH_BOOT__?: {
    locale?: string
    [key: string]: unknown
  }
}
