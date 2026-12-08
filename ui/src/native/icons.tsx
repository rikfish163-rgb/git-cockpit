import type { ComponentChildren } from 'preact';

function Icon({ children }: { children: ComponentChildren }) {
  return <svg class="line-icon" width="15" height="15" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true" focusable="false">{children}</svg>;
}

export function BranchIcon() {
  return <Icon><circle cx="6" cy="5" r="2.5" /><circle cx="6" cy="19" r="2.5" />
    <circle cx="18" cy="6" r="2.5" /><path d="M6 7.5v9m0-3c0-5 12-1 12-5" /></Icon>;
}
export function CloudUploadIcon() {
  return <Icon><path d="M7 17H6a4 4 0 0 1-.6-8A6 6 0 0 1 17 8a4.5 4.5 0 0 1 1 9h-1m-5 4v-9m-3 3 3-3 3 3" /></Icon>;
}
export function FileDiffIcon() {
  return <Icon><path d="M14 3H6v18h12V7l-4-4v4h4M9 11h6m-3-2v4m-3 4h6" /></Icon>;
}
export function ChevronDownIcon() {
  return <Icon><path d="m6 9 6 6 6-6" /></Icon>;
}
export function PullRequestIcon() {
  return <Icon><circle cx="6" cy="5" r="2.5" /><circle cx="6" cy="19" r="2.5" />
    <circle cx="18" cy="19" r="2.5" /><path d="M6 7.5v9m12 0V9a4 4 0 0 0-4-4h-2m2.5-2.5L12 5l2.5 2.5" /></Icon>;
}
export function SnapshotIcon() {
  return <Icon><path d="M3 7h4l2-3h6l2 3h4v13H3z" /><circle cx="12" cy="13" r="3" /></Icon>;
}
export function RefreshIcon() {
  return <Icon><path d="M20 10a8 8 0 1 0-2 8m2-13v5h-5" /></Icon>;
}
export function CloseIcon() {
  return <Icon><path d="m6 6 12 12M18 6 6 18" /></Icon>;
}
export function CheckIcon() {
  return <Icon><path d="m5 12 4 4 10-10" /></Icon>;
}
