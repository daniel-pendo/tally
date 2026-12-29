export function BrandMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M5 5v14M9.5 5v14M14 5v14M18.5 5v14" />
      <path d="M2.5 16.5 21.5 7.5" />
    </svg>
  );
}
