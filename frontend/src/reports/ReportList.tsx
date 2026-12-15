import { useId, type ReactNode } from 'react';
import { Link } from 'react-router';

/** Outline icons of the reports (24 × 24, drawn with the current colour). */
const ICONS = {
  monthly: (
    <>
      <rect x="3.5" y="5" width="17" height="15.5" rx="2" />
      <path d="M3.5 10h17M8 3v4M16 3v4" />
    </>
  ),
  fields: (
    <path d="m12 3.5 9 4.75-9 4.75-9-4.75zM3.5 12.5l8.5 4.5 8.5-4.5M3.5 16.5 12 21l8.5-4.5" />
  ),
  mentorProfile: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4.5 20.5c.6-4 3.6-6 7.5-6s6.9 2 7.5 6" />
    </>
  ),
  hiringPipeline: (
    <>
      <circle cx="9.5" cy="8" r="4" />
      <path d="M2.5 20.5c.6-4 3.4-6 7-6 1.5 0 2.9.35 4 1M15.5 18.5l2 2 4-4.5" />
    </>
  ),
  traineeHistory: <path d="M4 12a8 8 0 1 0 2.6-5.9L4 8.5M4 4v4.5h4.5M12 8v4.5l3 1.8" />,
} satisfies Record<string, ReactNode>;

export interface ReportLink {
  to: string;
  /** The report's name, already translated. */
  label: string;
  icon: keyof typeof ICONS;
}

/**
 * The reports of a Reports page (HR, Admin, Employee): one full-width link per row, under an optional group name. The
 * rows reach slightly past the page's text edge, so their icons line up with the page title.
 */
export function ReportList({ title, reports }: { title?: string; reports: ReportLink[] }) {
  const titleId = useId();
  const list = (
    <ul
      className={`divide-y divide-divider border-t border-border ${
        title
          ? // The short brand line under the group's name.
            'relative before:absolute before:start-3 before:-top-px before:h-0.5 before:w-8 before:rounded-full before:bg-brand'
          : 'border-b'
      }`}
    >
      {reports.map((report) => (
        <li key={report.to}>
          <Link
            to={report.to}
            className="group flex min-h-[52px] items-center gap-3 px-3 py-2 font-medium text-heading transition-[background-color] duration-150 hover:bg-primary-soft hover:text-heading focus-visible:-outline-offset-2 active:bg-primary-soft motion-reduce:transition-none"
          >
            <Icon className="size-[18px] text-primary">{ICONS[report.icon]}</Icon>
            <span className="min-w-0 flex-1">{report.label}</span>
            {/* Points forward and moves that way on hover: both mirrored in Arabic. */}
            <Icon className="size-4 text-muted transition-[color,translate] duration-150 group-hover:text-primary motion-safe:group-hover:translate-x-0.5 motion-reduce:transition-none rtl:-scale-x-100 motion-safe:rtl:group-hover:-translate-x-0.5">
              <path d="m9 5 7 7-7 7" />
            </Icon>
          </Link>
        </li>
      ))}
    </ul>
  );
  if (!title) return <div className="-mx-3 max-w-3xl">{list}</div>;
  return (
    <section aria-labelledby={titleId} className="-mx-3 max-w-3xl">
      <h2
        id={titleId}
        className="mb-3 px-3 text-(length:--ims-font-size-body) font-semibold tracking-normal text-heading"
      >
        {title}
      </h2>
      {list}
    </section>
  );
}

function Icon({ className, children }: { className: string; children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`flex-none ${className}`}
    >
      {children}
    </svg>
  );
}
