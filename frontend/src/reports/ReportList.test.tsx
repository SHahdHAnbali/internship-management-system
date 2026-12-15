import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ar from '../../public/i18n/ar.json?raw';
import en from '../../public/i18n/en.json?raw';
import { ReportsPage as AdminReportsPage } from '../features/admin/ReportsPage';
import { ReportsPage as EmployeeReportsPage } from '../features/employee/ReportsPage';
import { ReportsPage as HrReportsPage } from '../features/hr/ReportsPage';
import { renderPage, testI18n } from '../test/render';

/** The Reports pages of HR, Admin and Employee: each role's own reports as plain rows (no cards, no descriptions). */
const links = (root: HTMLElement) =>
  within(root)
    .getAllByRole('link')
    .map((link) => [link.textContent, link.getAttribute('href')]);

describe('Reports pages', () => {
  it('HR: the five reports in two named groups', () => {
    renderPage(<HrReportsPage />);
    expect(links(screen.getByRole('region', { name: 'reports.groups.training' }))).toEqual([
      ['reports.monthly.title', '/hr/reports/monthly'],
      ['reports.fields.title', '/hr/reports/fields'],
    ]);
    expect(links(screen.getByRole('region', { name: 'reports.groups.people' }))).toEqual([
      ['reports.mentorProfile.title', '/hr/reports/mentor-profile'],
      ['reports.hiringPipeline.title', '/hr/reports/hiring-pipeline'],
      ['hr.reports.traineeHistory.title', '/hr/reports/trainee-history'],
    ]);
    expect(screen.getAllByRole('link')).toHaveLength(5);
  });

  it.each([
    [
      'Admin',
      <AdminReportsPage key="a" />,
      [
        ['reports.monthly.title', '/admin/reports/monthly'],
        ['reports.fields.title', '/admin/reports/fields'],
      ],
    ],
    [
      'Employee',
      <EmployeeReportsPage key="e" />,
      [['reports.mentorProfile.title', '/employee/reports/mentor-profile']],
    ],
  ])('%s: one plain list, without group headings', (_role, page, expected) => {
    const { container } = renderPage(page);
    expect(links(container)).toEqual(expected);
    expect(screen.getAllByRole('list')).toHaveLength(1);
    expect(screen.getAllByRole('heading')).toHaveLength(1); // the page title only
  });

  it.each([
    ['HR', <HrReportsPage key="h" />],
    ['Admin', <AdminReportsPage key="a" />],
    ['Employee', <EmployeeReportsPage key="e" />],
  ])('%s: no descriptions; the icons are hidden from screen readers', (_role, page) => {
    const { container } = renderPage(page);
    expect(container.textContent).not.toMatch(/description/i);
    const icons = [...container.querySelectorAll('svg')];
    expect(icons).toHaveLength(screen.getAllByRole('link').length * 2); // the report's icon and the chevron
    for (const icon of icons) expect(icon).toHaveAttribute('aria-hidden', 'true');
  });

  it('the rows are reached with the keyboard, in order', async () => {
    renderPage(<HrReportsPage />);
    const user = userEvent.setup();
    for (const link of screen.getAllByRole('link')) {
      await user.tab();
      expect(link).toHaveFocus();
    }
  });

  it.each([
    ['ar', ar, ['التدريب', 'المتدربون والمدرّبون']],
    ['en', en, ['Training', 'Trainees and mentors']],
  ] as const)('%s: the approved group names', (language, raw, names) => {
    renderPage(<HrReportsPage />, { i18n: testI18n(JSON.parse(raw), language) });
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(names);
  });
});
