import { Navigate, type RouteObject } from 'react-router';
import { RequireRole, RequireSignedOut } from './auth/guards';
import { HomePage } from './features/public/HomePage';

/** The Interactive Admin Demo build (`vite --mode demo`); a constant `false`, removed, in every other build. */
const DEMO_MODE: boolean = import.meta.env.MODE === 'demo';

/**
 * Routes: public pages, sign-in, and one guarded area per role (the API enforces the same permissions on every request).
 * Everything except the homepage is code-split with route-level `lazy`.
 */
export const routes: RouteObject[] = [
  {
    // Public pages for signed-out visitors. A signed-in user (valid session) goes straight to their own area; nothing
    // is shown while the session is being checked, so the homepage does not flash before the redirect.
    element: <RequireSignedOut />,
    children: [
      { path: '/', element: <HomePage /> },
      {
        path: '/sign-in',
        lazy: () =>
          import('./features/public/SignInPage').then((m) => ({ Component: m.SignInPage })),
      },
    ],
  },
  // The Interactive Admin Demo (`demo` build) ships only the public pages and the Admin area: certificate
  // verification and the Trainee, Employee and HR areas are left out of that build entirely (docs/admin-demo.md).
  ...(DEMO_MODE
    ? []
    : ([
        {
          // Public certificate verification (AD-75 C12, C13): for everyone, signed in or not; the QR code links here.
          path: '/c/:code',
          lazy: () =>
            import('./features/public/CertificateVerificationPage').then((m) => ({
              Component: m.CertificateVerificationPage,
            })),
        },
        {
          path: '/sign-in/verify',
          lazy: () =>
            import('./features/public/VerifyLinkPage').then((m) => ({
              Component: m.VerifyLinkPage,
            })),
        },
        {
          // Trainee (PDF §4): the status board of their own applications, and the application form.
          path: '/trainee',
          element: <RequireRole role="Trainee" />,
          children: [
            {
              lazy: () =>
                import('./features/trainee/TraineeArea').then((m) => ({
                  Component: m.TraineeArea,
                })),
              children: [
                {
                  index: true,
                  lazy: () =>
                    import('./features/trainee/TraineeHome').then((m) => ({
                      Component: m.TraineeHome,
                    })),
                },
                {
                  path: 'profile',
                  lazy: () =>
                    import('./features/profile/ProfilePage').then((m) => ({
                      Component: m.ProfilePage,
                    })),
                },
                {
                  path: 'apply',
                  lazy: () =>
                    import('./features/trainee/ApplyPage').then((m) => ({
                      Component: m.ApplyPage,
                    })),
                },
                {
                  path: 'profile/complete',
                  lazy: () =>
                    import('./features/trainee/ProfileCompletePage').then((m) => ({
                      Component: m.ProfileCompletePage,
                    })),
                },
              ],
            },
          ],
        },
        {
          // Employee (PDF §4): available trainees, and my trainees with periodic notes.
          path: '/employee',
          element: <RequireRole role="Employee" />,
          children: [
            {
              lazy: () =>
                import('./features/employee/EmployeeArea').then((m) => ({
                  Component: m.EmployeeArea,
                })),
              children: [
                { index: true, element: <Navigate to="available" replace /> },
                {
                  path: 'profile',
                  lazy: () =>
                    import('./features/profile/ProfilePage').then((m) => ({
                      Component: m.ProfilePage,
                    })),
                },
                {
                  path: 'available',
                  lazy: () =>
                    import('./features/employee/AvailableTraineesPage').then((m) => ({
                      Component: m.AvailableTraineesPage,
                    })),
                },
                {
                  path: 'trainees',
                  lazy: () =>
                    import('./features/employee/MyTraineesPage').then((m) => ({
                      Component: m.MyTraineesPage,
                    })),
                },
                {
                  path: 'reports',
                  lazy: () =>
                    import('./features/employee/ReportsPage').then((m) => ({
                      Component: m.ReportsPage,
                    })),
                },
                {
                  path: 'reports/mentor-profile',
                  lazy: () =>
                    import('./reports/MentorProfileReport').then((m) => ({
                      Component: () => (
                        <m.MentorProfileReport scope="own" backTo="/employee/reports" />
                      ),
                    })),
                },
                // Final evaluation (R27, S2.1): read-only for its evaluators; also in the HR area, never the Admin's.
                {
                  path: 'evaluations',
                  lazy: () =>
                    import('./features/evaluation/EvaluationsPage').then((m) => ({
                      Component: () => <m.EvaluationsPage base="/employee/evaluations" />,
                    })),
                },
                {
                  path: 'evaluations/:applicationId',
                  lazy: () =>
                    import('./features/evaluation/EvaluationPage').then((m) => ({
                      Component: () => <m.EvaluationPage base="/employee/evaluations" />,
                    })),
                },
                // Correcting a submitted evaluation (R27, S2.4): its own page; the evaluation page stays read-only.
                {
                  path: 'evaluations/:applicationId/correct',
                  lazy: () =>
                    import('./features/evaluation/CorrectionPage').then((m) => ({
                      Component: () => <m.CorrectionPage base="/employee/evaluations" />,
                    })),
                },
              ],
            },
          ],
        },
        {
          // HR (PDF §4), so far: applications and mentor requests.
          path: '/hr',
          element: <RequireRole role="HR" />,
          children: [
            {
              lazy: () => import('./features/hr/HrArea').then((m) => ({ Component: m.HrArea })),
              children: [
                { index: true, element: <Navigate to="applications" replace /> },
                {
                  path: 'profile',
                  lazy: () =>
                    import('./features/profile/ProfilePage').then((m) => ({
                      Component: m.ProfilePage,
                    })),
                },
                {
                  path: 'applications',
                  lazy: () =>
                    import('./features/hr/ApplicationsPage').then((m) => ({
                      Component: m.ApplicationsPage,
                    })),
                },
                {
                  path: 'applications/:id',
                  lazy: () =>
                    import('./features/hr/ApplicationDetailPage').then((m) => ({
                      Component: m.ApplicationDetailPage,
                    })),
                },
                {
                  path: 'mentor-requests',
                  lazy: () =>
                    import('./features/hr/MentorRequestsPage').then((m) => ({
                      Component: m.MentorRequestsPage,
                    })),
                },
                {
                  path: 'trainings',
                  lazy: () =>
                    import('./features/hr/TrainingsPage').then((m) => ({
                      Component: m.TrainingsPage,
                    })),
                },
                // Final evaluation (R27, S2.1): read-only for the final mentor and the current responsible HR.
                {
                  path: 'evaluations',
                  lazy: () =>
                    import('./features/evaluation/EvaluationsPage').then((m) => ({
                      Component: () => <m.EvaluationsPage base="/hr/evaluations" />,
                    })),
                },
                // Certificates Phase 2H: revocation, correction request and reactivation by the current responsible HR.
                {
                  path: 'certificates',
                  lazy: () =>
                    import('./features/hr/CertificatesPage').then((m) => ({
                      Component: m.CertificatesPage,
                    })),
                },
                {
                  path: 'signature',
                  lazy: () =>
                    import('./features/hr/SignaturePage').then((m) => ({
                      Component: m.SignaturePage,
                    })),
                },
                {
                  path: 'evaluations/:applicationId',
                  lazy: () =>
                    import('./features/evaluation/EvaluationPage').then((m) => ({
                      Component: () => <m.EvaluationPage base="/hr/evaluations" />,
                    })),
                },
                // Correcting a submitted evaluation (R27, S2.4): its own page; the evaluation page stays read-only.
                {
                  path: 'evaluations/:applicationId/correct',
                  lazy: () =>
                    import('./features/evaluation/CorrectionPage').then((m) => ({
                      Component: () => <m.CorrectionPage base="/hr/evaluations" />,
                    })),
                },
                {
                  path: 'reports',
                  lazy: () =>
                    import('./features/hr/ReportsPage').then((m) => ({
                      Component: m.ReportsPage,
                    })),
                },
                {
                  path: 'reports/monthly',
                  lazy: () =>
                    import('./reports/MonthlyReport').then((m) => ({
                      Component: () => <m.MonthlyReport area="hr" backTo="/hr/reports" />,
                    })),
                },
                {
                  path: 'reports/fields',
                  lazy: () =>
                    import('./reports/FieldsReport').then((m) => ({
                      Component: () => <m.FieldsReport area="hr" backTo="/hr/reports" />,
                    })),
                },
                {
                  path: 'reports/mentor-profile',
                  lazy: () =>
                    import('./reports/MentorProfileReport').then((m) => ({
                      Component: () => <m.MentorProfileReport scope="all" backTo="/hr/reports" />,
                    })),
                },
                {
                  path: 'reports/hiring-pipeline',
                  lazy: () =>
                    import('./reports/HiringPipelineReport').then((m) => ({
                      Component: m.HiringPipelineReport,
                    })),
                },
                {
                  path: 'reports/trainee-history',
                  lazy: () =>
                    import('./features/hr/TraineeHistoryReport').then((m) => ({
                      Component: m.TraineeHistoryReport,
                    })),
                },
              ],
            },
          ],
        },
        {
          // Ordinary Google users (no role): their own account only.
          path: '/account',
          element: <RequireRole role={null} />,
          children: [
            {
              index: true,
              lazy: () =>
                import('./features/areas/AreaHome').then((m) => ({
                  Component: () => <m.AreaHome area="account" />,
                })),
            },
          ],
        },
      ] satisfies RouteObject[])),
  {
    path: '/admin',
    element: <RequireRole role="Admin" />,
    children: [
      {
        lazy: () =>
          import('./features/admin/AdminLayout').then((m) => ({ Component: m.AdminLayout })),
        children: [
          { index: true, element: <Navigate to="fields" replace /> },
          {
            path: 'profile',
            lazy: () =>
              import('./features/profile/ProfilePage').then((m) => ({ Component: m.ProfilePage })),
          },
          {
            path: 'fields',
            lazy: () =>
              import('./features/admin/FieldsPage').then((m) => ({ Component: m.FieldsPage })),
          },
          {
            path: 'evaluation-criteria',
            lazy: () =>
              import('./features/admin/CriteriaPage').then((m) => ({ Component: m.CriteriaPage })),
          },
          {
            path: 'users',
            lazy: () =>
              import('./features/admin/UsersPage').then((m) => ({ Component: m.UsersPage })),
          },
          {
            path: 'accepted-trainees',
            lazy: () =>
              import('./features/admin/AcceptedTraineesPage').then((m) => ({
                Component: m.AcceptedTraineesPage,
              })),
          },
          {
            path: 'reports',
            lazy: () =>
              import('./features/admin/ReportsPage').then((m) => ({ Component: m.ReportsPage })),
          },
          {
            path: 'reports/monthly',
            lazy: () =>
              import('./reports/MonthlyReport').then((m) => ({
                Component: () => <m.MonthlyReport area="admin" backTo="/admin/reports" />,
              })),
          },
          {
            path: 'reports/fields',
            lazy: () =>
              import('./reports/FieldsReport').then((m) => ({
                Component: () => <m.FieldsReport area="admin" backTo="/admin/reports" />,
              })),
          },
          {
            path: 'audit-log',
            lazy: () =>
              import('./features/admin/AuditLogPage').then((m) => ({ Component: m.AuditLogPage })),
          },
          {
            path: 'settings',
            lazy: () =>
              import('./features/admin/SettingsPage').then((m) => ({ Component: m.SettingsPage })),
          },
          {
            path: 'certificate',
            lazy: () =>
              import('./features/admin/certificate/CertificateTemplatePage').then((m) => ({
                Component: m.CertificateTemplatePage,
              })),
          },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
];
