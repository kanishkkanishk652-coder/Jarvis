import { useEffect, useState, type FormEvent } from 'react';
import type { EmailDraftPayload } from '../types/jarvis';

interface SendEmailModalProps {
  draft: EmailDraftPayload | null;
  savingDraft: boolean;
  sending: boolean;
  error: string | null;
  statusMessage: string | null;
  onClose: () => void;
  onSaveDraft: (payload: EmailDraftPayload) => void;
  onDeleteDraft?: (draftId: string) => void;
  onConfirmSend: (finalPayload: EmailDraftPayload) => void;
}

export function SendEmailModal({
  draft,
  savingDraft,
  sending,
  error,
  statusMessage,
  onClose,
  onSaveDraft,
  onDeleteDraft,
  onConfirmSend,
}: SendEmailModalProps) {
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [sendConfirmed, setSendConfirmed] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  useEffect(() => {
    if (draft) {
      setTo(draft.to);
      setSubject(draft.subject);
      setBody(draft.body);
      setSendConfirmed(false);
      setConfirmDiscard(false);
    }
  }, [draft]);

  useEffect(() => {
    if (!draft) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !sending && !savingDraft) onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [draft, sending, savingDraft, onClose]);

  if (!draft) return null;

  const isBusy = sending || savingDraft;
  const hasValidTo = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to.trim());
  const canSaveDraft = Boolean(subject.trim() && body.trim() && !isBusy);
  const canSend = Boolean(hasValidTo && subject.trim() && body.trim() && sendConfirmed && !isBusy);

  const buildPayload = (): EmailDraftPayload => ({
    ...draft,
    to: to.trim(),
    recipientName: draft.recipientName || to.trim() || 'Recipient',
    subject: subject.trim(),
    body: body.trim(),
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSend) return;
    onConfirmSend(buildPayload());
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="send-email-modal-title"
      onClick={() => !isBusy && onClose()}
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-xl rounded-xl bg-surface-container-low border border-outline-variant p-6 flex flex-col gap-4 shadow-2xl max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-mono text-[11px] text-primary">
                {draft.draftId ? 'Saved inside Gmail Drafts' : 'Gmail Draft Composer'}
              </span>
              {draft.draftId && (
                <a
                  href="https://mail.google.com/mail/u/0/#drafts"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-[11px] text-secondary hover:underline"
                >
                  <span>Open in Gmail</span>
                  <span className="material-symbols-outlined text-[13px]" aria-hidden="true">
                    open_in_new
                  </span>
                </a>
              )}
            </div>
            <h3
              id="send-email-modal-title"
              className="font-headline text-[20px] leading-[26px] font-semibold text-on-surface mt-0.5 truncate"
            >
              {draft.recipientName && draft.recipientName !== 'Recipient'
                ? `Email for ${draft.recipientName}`
                : 'Review Gmail Draft'}
            </h3>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="Close email composer"
            className="w-9 h-9 rounded-full bg-surface-container-high border border-outline-variant text-on-surface-variant hover:text-on-surface flex items-center justify-center cursor-pointer shrink-0"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              close
            </span>
          </button>
        </div>

        <label className="flex flex-col gap-1">
          <span className="font-label text-[12px] font-semibold text-on-surface-variant">
            To (Recipient Email)
          </span>
          <input
            type="email"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            placeholder="name@company.com"
            className="rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[14px] text-on-surface placeholder:text-outline focus:border-primary focus:outline-none"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="font-label text-[12px] font-semibold text-on-surface-variant">
            Subject
          </span>
          <input
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            required
            className="rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[14px] text-on-surface focus:border-primary focus:outline-none"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="font-label text-[12px] font-semibold text-on-surface-variant">
            Message Body
          </span>
          <textarea
            rows={7}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            required
            className="rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[14px] text-on-surface focus:border-primary focus:outline-none resize-y"
          />
        </label>

        <label className="flex items-start gap-2.5 rounded-lg bg-surface-container border border-outline-variant p-3 cursor-pointer">
          <input
            type="checkbox"
            checked={sendConfirmed}
            onChange={(e) => setSendConfirmed(e.target.checked)}
            className="mt-0.5 h-4 w-4 accent-primary cursor-pointer"
          />
          <span className="font-body text-[13px] leading-[18px] text-on-surface">
            I have reviewed this draft and clearly confirm sending it from my Gmail account.
          </span>
        </label>

        {statusMessage && !error && (
          <div className="rounded-lg bg-secondary-container/40 border border-secondary/40 px-3 py-2 text-secondary font-body text-[13px]">
            {statusMessage}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-lg bg-error-container/60 border border-error/40 px-3 py-2 text-on-error-container font-body text-[13px]"
          >
            {error}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div>
            {draft.draftId && onDeleteDraft && (
              confirmDiscard ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onDeleteDraft(draft.draftId!)}
                    className="px-3 py-1.5 rounded-full bg-error-container text-on-error-container border border-error/40 font-label text-[12px] font-semibold cursor-pointer"
                  >
                    Confirm Delete Draft
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setConfirmDiscard(false)}
                    className="font-label text-[12px] text-on-surface-variant hover:text-on-surface cursor-pointer"
                  >
                    Keep
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setConfirmDiscard(true)}
                  className="font-label text-[12px] font-semibold text-error hover:underline cursor-pointer"
                >
                  Delete Draft
                </button>
              )
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!canSaveDraft}
              onClick={() => onSaveDraft(buildPayload())}
              className="px-4 py-2 rounded-full bg-surface-container-high text-secondary border border-outline-variant font-label text-[13px] font-semibold hover:border-secondary disabled:opacity-50 cursor-pointer"
            >
              {savingDraft
                ? 'Saving to Gmail...'
                : draft.draftId
                  ? 'Update Gmail Draft'
                  : 'Save Draft in Gmail'}
            </button>

            <button
              type="submit"
              disabled={!canSend}
              className="px-4 py-2 rounded-full bg-primary text-on-primary font-label text-[13px] font-semibold hover:bg-primary-container disabled:opacity-50 cursor-pointer"
            >
              {sending ? 'Sending...' : 'Confirm & Send Email'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
