import { useEffect, useId, useState, type FormEvent } from 'react';
import { useBlocker } from 'react-router';
import { Dialog } from '../../components/Dialog';
import { useI18n } from '../../i18n/context';
import { ApiError } from '../../lib/api';
import { errorMessageKey } from '../../lib/errorMessage';
import { COMMENT_MAX_LENGTH, commentLength } from './comment';
import { evaluationApi } from './evaluationApi';
import type { EvaluationDetail, HiringRecommendation } from './models';

const SCORES = [1, 2, 3, 4, 5] as const;
const RECOMMENDATIONS: HiringRecommendation[] = ['Yes', 'Maybe', 'No'];

type Problem = 'conflict' | 'criteriaChanged' | 'alreadySubmitted' | 'failed';
/** Why a submission did not happen (S2.3); a changed criteria set has its own dialog. */
type SubmitProblem =
  | 'saveFirst'
  | 'missing'
  | 'incomplete'
  | 'conflict'
  | 'alreadySubmitted'
  | 'uncertain';
const RELOAD_AFTER: SubmitProblem[] = ['incomplete', 'conflict', 'alreadySubmitted', 'uncertain'];

/**
 * The shared final evaluation draft (R27 stage S2.2; AD-66, AD-68 G5/G8, owner decisions of 2026-11-22, AD-70), for the
 * training's final mentor and current responsible HR. A score from 1 to 5 per active criterion: a criterion never scored
 * starts unselected, a saved score is selected and can change but never be cleared (there is no "no score" option); an
 * optional comment and hiring recommendation. "Save draft" sends the revision it was loaded with: when the other
 * evaluator saved in between, nothing is overwritten; what was typed stays on screen and the latest version replaces it
 * only after an explicit confirmation. Only the last-saved time is shown, never who saved.
 *
 * Submission (S2.3; owner decisions of 2026-11-23, AD-71): "Submit evaluation" submits what is saved, never what is on
 * screen: with unsaved changes it asks to save first (no combined save and submit), and with anything missing it lists
 * what (unscored criteria, comment, recommendation). An explicit confirmation sends the saved revision and the criteria
 * fingerprint, once (the buttons are disabled meanwhile; never retried automatically). A changed criteria set opens its
 * own dialog and reloads only on request; any other refusal or an unconfirmed result offers to reload the evaluation.
 */
export function DraftForm({
  evaluation,
  onSaved,
  onReload,
}: {
  evaluation: EvaluationDetail;
  onSaved: (evaluation: EvaluationDetail) => void;
  /** Loads the latest saved version (the caller remounts this form with it). */
  onReload: () => void;
}) {
  const { t, language } = useI18n();
  const id = useId();
  const saved = evaluation.draft!;
  const [revision, setRevision] = useState(evaluation.revision ?? 0);
  const [baseline, setBaseline] = useState(saved);
  const [scores, setScores] = useState<Record<string, number>>(saved.scores);
  const [comment, setComment] = useState(saved.comment ?? '');
  const [recommendation, setRecommendation] = useState<HiringRecommendation | null>(
    saved.hiringRecommendation,
  );
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  /** The message of a 'failed' save: the shared one when it says more (network, session, permission…). */
  const [failedKey, setFailedKey] = useState('evaluation.draft.saveFailed');
  const [commentTooLong, setCommentTooLong] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [confirmingSubmit, setConfirmingSubmit] = useState(false);
  const [submitProblem, setSubmitProblem] = useState<SubmitProblem | null>(null);
  const [criteriaChanged, setCriteriaChanged] = useState(false);

  const length = commentLength(comment);
  const dirty =
    comment !== (baseline.comment ?? '') ||
    recommendation !== baseline.hiringRecommendation ||
    evaluation.criteria.some((c) => scores[c.id] !== baseline.scores[c.id]);

  // What the saved draft still lacks (the server checks again, under lock): a submission uses what is saved.
  const missingScores = evaluation.criteria.filter((c) => baseline.scores[c.id] === undefined);
  const missingComment = (baseline.comment ?? '').trim() === '';
  // A draft saved under the earlier, longer limit: it must be shortened (and saved) before it can be submitted.
  const savedCommentTooLong = commentLength(baseline.comment ?? '') > COMMENT_MAX_LENGTH;
  const missingRecommendation = baseline.hiringRecommendation === null;
  const incomplete =
    missingComment || savedCommentTooLong || missingRecommendation || missingScores.length > 0;

  // In-app navigation to another page while something is unsaved asks first (UAT 2026-11-22): stay, or leave and lose it.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty && currentLocation.pathname !== nextLocation.pathname,
  );

  // Warn before leaving the page (reload, close, another site) while something is unsaved.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (length > COMMENT_MAX_LENGTH) {
      setCommentTooLong(true);
      return;
    }
    setSaving(true);
    setProblem(null);
    try {
      const result = await evaluationApi.saveDraft(evaluation.applicationId, {
        revision,
        comment: comment.trim() === '' ? null : comment,
        hiringRecommendation: recommendation,
        // Only scored active criteria; a criterion never scored is left out (it stays unscored).
        scores: Object.fromEntries(
          evaluation.criteria
            .filter((c) => scores[c.id] !== undefined)
            .map((c) => [c.id, scores[c.id]!]),
        ),
      });
      const draft = result.draft!;
      setRevision(result.revision ?? revision);
      setBaseline(draft);
      setScores(draft.scores);
      setComment(draft.comment ?? '');
      setRecommendation(draft.hiringRecommendation);
      setJustSaved(true);
      setSubmitProblem(null);
      onSaved(result);
    } catch (error) {
      const code = error instanceof ApiError && error.status === 409 ? error.code : undefined;
      const shared = errorMessageKey(error);
      setFailedKey(shared === 'errors.generic' ? 'evaluation.draft.saveFailed' : shared);
      setProblem(
        code === 'conflict.concurrent_update'
          ? 'conflict'
          : code === 'evaluation.criteria_changed'
            ? 'criteriaChanged'
            : code === 'evaluation.already_submitted'
              ? 'alreadySubmitted'
              : 'failed',
      );
    } finally {
      setSaving(false);
    }
  };

  const edited = () => {
    setJustSaved(false);
    setSubmitProblem(null);
  };

  const requestSubmit = () => {
    if (saving || submitting) return;
    if (dirty) return setSubmitProblem('saveFirst');
    if (incomplete) return setSubmitProblem('missing');
    setSubmitProblem(null);
    setConfirmingSubmit(true);
  };

  const submit = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const result = await evaluationApi.submit(evaluation.applicationId, {
        revision,
        criteriaVersion: evaluation.criteriaVersion ?? '',
      });
      setConfirmingSubmit(false);
      onSaved(result); // submitted: the page shows it read-only
    } catch (error) {
      setConfirmingSubmit(false);
      const code = error instanceof ApiError && error.status === 409 ? error.code : undefined;
      if (code === 'evaluation.criteria_changed') {
        setCriteriaChanged(true);
      } else {
        setSubmitProblem(
          code === 'evaluation.incomplete'
            ? 'incomplete'
            : code === 'conflict.concurrent_update'
              ? 'conflict'
              : code === 'evaluation.already_submitted'
                ? 'alreadySubmitted'
                : 'uncertain', // not confirmed either way: reload to see, never resend automatically
        );
      }
    } finally {
      setSubmitting(false);
    }
  };
  const status = saving
    ? t('evaluation.draft.saving')
    : dirty
      ? t('evaluation.draft.unsaved')
      : justSaved
        ? t('evaluation.draft.saved')
        : '';
  const stale = problem !== null && problem !== 'failed';

  return (
    <form onSubmit={(e) => void save(e)} noValidate className="flex flex-col gap-6">
      {evaluation.commentOnly ? (
        <p className="text-muted">{t('evaluation.commentOnly')}</p>
      ) : (
        <>
          <p className="text-small text-muted">{t('evaluation.draft.hint')}</p>
          {evaluation.criteria.map((c) => {
            // The interface language's name first, the other under it, each in its own language and direction.
            const arabic = { lang: 'ar', dir: 'rtl', text: c.nameAr } as const;
            const english = { lang: 'en', dir: 'ltr', text: c.nameEn } as const;
            const [main, other] = language === 'ar' ? [arabic, english] : [english, arabic];
            return (
              <fieldset key={c.id} className="rounded-card border border-border px-4 py-3">
                {/* As in the submitted view: each line keeps the page's direction, so it starts at the page's
                    start edge (wrapped lines too), and holds the name inline in its own language and direction. */}
                <legend className="flex flex-col items-start px-1">
                  <span className="text-heading">
                    <span lang={main.lang} dir={main.dir}>
                      {main.text}
                    </span>
                  </span>
                  <span className="text-small text-muted">
                    <span lang={other.lang} dir={other.dir}>
                      {other.text}
                    </span>
                  </span>
                </legend>
                <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
                  {SCORES.map((score) => (
                    <label key={score} className="flex items-center gap-2">
                      <input
                        type="radio"
                        name={`${id}-score-${c.id}`}
                        value={score}
                        checked={scores[c.id] === score}
                        onChange={() => {
                          setScores((now) => ({ ...now, [c.id]: score }));
                          edited();
                        }}
                      />
                      {score}
                    </label>
                  ))}
                </div>
              </fieldset>
            );
          })}
        </>
      )}

      <div className="flex flex-col gap-1">
        <label className="ims-label" htmlFor={`${id}-comment`}>
          {t('evaluation.draft.comment')}
        </label>
        <textarea
          id={`${id}-comment`}
          className="ims-input min-h-32"
          dir="auto"
          value={comment}
          onChange={(event) => {
            setComment(event.target.value);
            setCommentTooLong(false);
            edited();
          }}
          aria-invalid={commentTooLong}
          aria-describedby={`${id}-count${commentTooLong ? ` ${id}-comment-error` : ''}`}
        />
        <p id={`${id}-count`} className="text-small text-muted" dir="ltr">
          {t('evaluation.draft.commentCount', { count: length, max: COMMENT_MAX_LENGTH })}
        </p>
        {commentTooLong && (
          <p id={`${id}-comment-error`} role="alert" className="ims-error">
            {t('evaluation.draft.commentTooLong', { max: COMMENT_MAX_LENGTH })}
          </p>
        )}
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="ims-label mb-1">{t('evaluation.draft.recommendation')}</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {[...RECOMMENDATIONS, null].map((value) => (
            <label key={value ?? 'none'} className="flex items-center gap-2">
              <input
                type="radio"
                name={`${id}-recommendation`}
                value={value ?? ''}
                checked={recommendation === value}
                onChange={() => {
                  setRecommendation(value);
                  edited();
                }}
              />
              {t(`evaluation.draft.recommendations.${value ?? 'none'}`)}
            </label>
          ))}
        </div>
      </fieldset>

      {problem && (
        <div role="alert" className="ims-error flex flex-col items-start gap-2">
          <p>
            {t(
              {
                conflict: 'evaluation.draft.conflict',
                criteriaChanged: 'evaluation.draft.criteriaChanged',
                alreadySubmitted: 'evaluation.draft.alreadySubmitted',
                failed: failedKey,
              }[problem],
            )}
          </p>
          {stale && (
            <button type="button" className="ims-btn-outline" onClick={() => setConfirming(true)}>
              {t('evaluation.draft.loadLatest')}
            </button>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button
          type="submit"
          className="ims-btn-primary"
          disabled={saving || problem === 'alreadySubmitted'}
        >
          {t('evaluation.draft.save')}
        </button>
        {dirty && !stale && (
          <button type="button" className="ims-btn-text" onClick={() => setConfirming(true)}>
            {t('evaluation.draft.discard')}
          </button>
        )}
        <span className="text-small text-muted" aria-live="polite">
          {status}
        </span>
      </div>
      <div className="flex flex-col items-start gap-2 border-t border-divider pt-4">
        <button
          type="button"
          className="ims-btn-primary"
          aria-disabled={dirty || incomplete || saving || submitting}
          aria-describedby={submitProblem ? `${id}-submit-problem` : undefined}
          disabled={submitting}
          onClick={requestSubmit}
        >
          {submitting ? t('evaluation.submit.submitting') : t('evaluation.submit.action')}
        </button>
        {submitProblem && (
          <div
            id={`${id}-submit-problem`}
            role="alert"
            className="ims-error flex flex-col items-start gap-2"
          >
            {submitProblem === 'missing' ? (
              <>
                <p>{t('evaluation.submit.missingTitle')}</p>
                <ul className="list-disc ps-5">
                  {missingScores.map((c) => (
                    <li key={c.id}>
                      {t('evaluation.submit.missingScore', {
                        name: language === 'ar' ? c.nameAr : c.nameEn,
                      })}
                    </li>
                  ))}
                  {missingComment && <li>{t('evaluation.submit.missingComment')}</li>}
                  {savedCommentTooLong && (
                    <li>{t('evaluation.submit.commentTooLong', { max: COMMENT_MAX_LENGTH })}</li>
                  )}
                  {missingRecommendation && <li>{t('evaluation.submit.missingRecommendation')}</li>}
                </ul>
              </>
            ) : (
              <p>
                {t(
                  {
                    saveFirst: 'evaluation.submit.saveFirst',
                    incomplete: 'evaluation.submit.incomplete',
                    conflict: 'evaluation.submit.conflict',
                    alreadySubmitted: 'evaluation.submit.alreadySubmitted',
                    uncertain: 'evaluation.submit.uncertain',
                  }[submitProblem],
                )}
              </p>
            )}
            {RELOAD_AFTER.includes(submitProblem) && (
              <button type="button" className="ims-btn-outline" onClick={onReload}>
                {t('evaluation.submit.reload')}
              </button>
            )}
          </div>
        )}
      </div>

      {baseline.lastSavedAt && (
        <p className="text-small text-muted">
          {t('evaluation.draft.lastSaved', {
            time: new Date(baseline.lastSavedAt).toLocaleString(language),
          })}
        </p>
      )}

      <Dialog
        open={blocker.state === 'blocked'}
        title={t('evaluation.draft.leaveTitle')}
        onClose={() => blocker.reset?.()}
      >
        <div className="flex flex-col gap-4">
          <p className="text-heading">{t('evaluation.draft.leaveText')}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="ims-btn-text" onClick={() => blocker.reset?.()}>
              {t('evaluation.draft.stay')}
            </button>
            <button type="button" className="ims-btn-primary" onClick={() => blocker.proceed?.()}>
              {t('evaluation.draft.leave')}
            </button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={confirmingSubmit}
        title={t('evaluation.submit.confirmTitle')}
        onClose={() => {
          if (!submitting) setConfirmingSubmit(false);
        }}
      >
        <div className="flex flex-col gap-4">
          <p className="text-heading">{t('evaluation.submit.confirmText')}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              className="ims-btn-text"
              disabled={submitting}
              onClick={() => setConfirmingSubmit(false)}
            >
              {t('evaluation.submit.cancel')}
            </button>
            <button
              type="button"
              className="ims-btn-primary"
              disabled={submitting}
              onClick={() => void submit()}
            >
              {submitting ? t('evaluation.submit.submitting') : t('evaluation.submit.confirm')}
            </button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={criteriaChanged}
        title={t('evaluation.submit.criteriaChangedTitle')}
        onClose={() => setCriteriaChanged(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-heading">{t('evaluation.submit.criteriaChangedText')}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              className="ims-btn-text"
              onClick={() => setCriteriaChanged(false)}
            >
              {t('evaluation.submit.close')}
            </button>
            <button
              type="button"
              className="ims-btn-primary"
              onClick={() => {
                setCriteriaChanged(false);
                // Saved scores stay on the server; unsaved edits (none when submitting) are never dropped silently.
                if (dirty) setConfirming(true);
                else onReload();
              }}
            >
              {t('evaluation.submit.showUpdated')}
            </button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={confirming}
        title={t('evaluation.draft.confirmTitle')}
        onClose={() => setConfirming(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-heading">{t('evaluation.draft.confirmText')}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="ims-btn-text" onClick={() => setConfirming(false)}>
              {t('evaluation.draft.keepEditing')}
            </button>
            <button
              type="button"
              className="ims-btn-primary"
              onClick={() => {
                setConfirming(false);
                onReload();
              }}
            >
              {t('evaluation.draft.confirmDiscard')}
            </button>
          </div>
        </div>
      </Dialog>
    </form>
  );
}
