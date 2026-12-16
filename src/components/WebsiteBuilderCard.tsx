import { useEffect, useRef, useState } from 'react';
import type { BuiltWebsite } from '../types/jarvis';

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      [subIndex: number]: { transcript: string };
    };
  };
}

interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionConstructor = new () => BrowserSpeechRecognition;

interface WebsiteBuilderCardProps {
  sites: BuiltWebsite[];
  activeSiteId: string | null;
  building: boolean;
  summaryMessage: string | null;
  errorMessage: string | null;
  onSelectSite: (id: string) => void;
  onBuildWebsite: (prompt: string, title?: string) => void;
  onEditWebsite: (instruction: string) => void;
  onUndoEdit: (siteId: string) => void;
  onDeleteSite: (siteId: string) => void;
}

export function WebsiteBuilderCard({
  sites,
  activeSiteId,
  building,
  summaryMessage,
  errorMessage,
  onSelectSite,
  onBuildWebsite,
  onEditWebsite,
  onUndoEdit,
  onDeleteSite,
}: WebsiteBuilderCardProps) {
  const activeSite = sites.find((s) => s.id === activeSiteId) ?? sites[0] ?? null;

  const [creatingNew, setCreatingNew] = useState(false);
  const [promptInput, setPromptInput] = useState('');
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [expanded, setExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copied, setCopied] = useState(false);
  const [listeningMic, setListeningMic] = useState(false);
  const [speechPreview, setSpeechPreview] = useState('');
  const [micError, setMicError] = useState<string | null>(null);
  const [downloadHref, setDownloadHref] = useState<string | null>(null);

  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const transcriptRef = useRef('');

  const isBuildMode = creatingNew || !activeSite;

  useEffect(() => {
    setConfirmDelete(false);
  }, [activeSite?.id, creatingNew]);

  useEffect(() => {
    if (activeSiteId) {
      setCreatingNew(false);
    }
  }, [activeSiteId]);

  useEffect(() => {
    if (!activeSite?.html) {
      setDownloadHref(null);
      return;
    }
    const blob = new Blob([activeSite.html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    setDownloadHref(url);
    return () => URL.revokeObjectURL(url);
  }, [activeSite?.html]);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore cleanup error
      }
    };
  }, []);

  const dispatchCommand = (text: string) => {
    const clean = text.trim();
    if (!clean || building) return;
    if (isBuildMode) {
      onBuildWebsite(clean);
      setCreatingNew(false);
    } else {
      onEditWebsite(clean);
    }
    setPromptInput('');
  };

  const toggleVoiceCommand = () => {
    setMicError(null);
    if (listeningMic) {
      try {
        recognitionRef.current?.stop();
      } catch {
        setListeningMic(false);
      }
      return;
    }

    const win = window as unknown as {
      SpeechRecognition?: SpeechRecognitionConstructor;
      webkitSpeechRecognition?: SpeechRecognitionConstructor;
    };
    const SpeechRec = win.SpeechRecognition || win.webkitSpeechRecognition;

    if (!SpeechRec) {
      setMicError('Direct browser mic dictation is unavailable here. Use the Neural Core live mic or type your command.');
      return;
    }

    const rec = new SpeechRec();
    rec.continuous = false;
    rec.interimResults = true;
    rec.lang = 'en-US';
    transcriptRef.current = '';
    setSpeechPreview('');

    rec.onresult = (event) => {
      let full = '';
      for (let i = 0; i < event.results.length; i += 1) {
        full += event.results[i]?.[0]?.transcript ?? '';
      }
      transcriptRef.current = full.trim();
      setSpeechPreview(transcriptRef.current);
      setPromptInput(transcriptRef.current);
    };

    rec.onerror = (ev) => {
      setListeningMic(false);
      if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
        setMicError(`Microphone error: ${ev.error || 'access denied'}.`);
      }
    };

    rec.onend = () => {
      setListeningMic(false);
      const spoken = transcriptRef.current.trim();
      setSpeechPreview('');
      if (spoken) {
        dispatchCommand(spoken);
      }
    };

    recognitionRef.current = rec;
    try {
      rec.start();
      setListeningMic(true);
    } catch {
      setListeningMic(false);
      setMicError('Could not start microphone.');
    }
  };

  const handleCopyHtml = async () => {
    if (!activeSite?.html) return;
    try {
      await navigator.clipboard.writeText(activeSite.html);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setMicError('Clipboard copy was blocked by the browser.');
    }
  };

  const downloadFilename = activeSite
    ? `${activeSite.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'jarvis-website'}.html`
    : 'jarvis-website.html';

  const renderPromptBar = (inModal: boolean) => (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        dispatchCommand(promptInput);
      }}
      className="flex flex-col gap-2"
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={toggleVoiceCommand}
          disabled={building}
          className={`h-9 px-3 rounded-lg text-[12px] font-semibold flex items-center gap-1.5 shrink-0 transition-colors cursor-pointer disabled:opacity-50 ${
            listeningMic
              ? 'bg-error text-on-error animate-pulse'
              : 'bg-primary text-on-primary hover:brightness-110'
          }`}
          title={
            isBuildMode
              ? 'Speak to build a website'
              : 'Speak to edit the current website'
          }
        >
          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
            {listeningMic ? 'graphic_eq' : 'mic'}
          </span>
          <span>
            {listeningMic
              ? 'Listening...'
              : isBuildMode
                ? 'Speak Build'
                : 'Speak Edit'}
          </span>
        </button>

        <input
          type="text"
          value={promptInput}
          onChange={(e) => setPromptInput(e.target.value)}
          disabled={building}
          placeholder={
            isBuildMode
              ? 'Describe the website to build...'
              : `Edit "${activeSite?.title}" by voice or text...`
          }
          className="flex-1 min-w-0 h-9 px-3 rounded-lg bg-surface-container-low border border-outline-variant text-[12px] text-on-surface placeholder:text-on-surface-variant focus:outline-none focus:border-primary"
        />

        <button
          type="submit"
          disabled={building || !promptInput.trim()}
          className="h-9 px-3 rounded-lg bg-secondary/20 border border-secondary/40 text-secondary hover:bg-secondary/30 text-[12px] font-semibold shrink-0 transition-colors cursor-pointer disabled:opacity-40"
        >
          {building ? 'Working...' : isBuildMode ? 'Build' : 'Apply'}
        </button>
      </div>

      {!inModal && listeningMic && speechPreview && (
        <p className="font-mono text-[11px] text-primary px-1">
          Heard: "{speechPreview}"
        </p>
      )}
    </form>
  );

  return (
    <>
      <div
        id="website-studio"
        className="bg-surface-container border border-outline-variant rounded-2xl p-5 flex flex-col gap-4"
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="font-title text-[16px] leading-[22px] font-semibold text-on-surface">
              Voice Web Studio
            </h2>
            <p className="font-mono text-[11px] text-on-surface-variant">
              {sites.length === 0
                ? 'Speak or describe any website to build live'
                : `${sites.length} cloud-synced ${sites.length === 1 ? 'site' : 'sites'}`}
            </p>
          </div>

          <div className="flex items-center gap-1.5">
            {activeSite && !creatingNew && (
              <button
                type="button"
                onClick={() => setCreatingNew(true)}
                className="h-7 px-2.5 rounded-md bg-surface-container-high border border-outline-variant text-[11px] font-semibold text-on-surface hover:border-primary hover:text-primary transition-colors cursor-pointer"
              >
                + New
              </button>
            )}
            {creatingNew && activeSite && (
              <button
                type="button"
                onClick={() => setCreatingNew(false)}
                className="h-7 px-2.5 rounded-md bg-surface-container-high border border-outline-variant text-[11px] font-semibold text-secondary hover:border-secondary transition-colors cursor-pointer"
              >
                Back to Site
              </button>
            )}
            {activeSite && (
              <button
                type="button"
                onClick={() => setExpanded(true)}
                aria-label="Open fullscreen website studio"
                title="Expand preview & voice edit fullscreen"
                className="w-7 h-7 rounded-md bg-surface-container-high border border-outline-variant text-on-surface-variant hover:text-primary hover:border-primary flex items-center justify-center transition-colors cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  open_in_full
                </span>
              </button>
            )}
          </div>
        </div>

        {sites.length > 0 && !creatingNew && (
          <div className="flex items-center gap-2">
            <select
              aria-label="Select built website"
              value={activeSite?.id ?? ''}
              onChange={(e) => onSelectSite(e.target.value)}
              className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-surface-container-low border border-outline-variant text-[12px] font-medium text-on-surface focus:outline-none focus:border-primary"
            >
              {sites.map((site) => (
                <option key={site.id} value={site.id}>
                  {site.title}
                </option>
              ))}
            </select>

            {activeSite?.previousHtml && (
              <button
                type="button"
                onClick={() => onUndoEdit(activeSite.id)}
                disabled={building}
                title="Undo last voice edit"
                className="h-8 px-2.5 rounded-lg bg-surface-container-high border border-outline-variant text-[11px] font-semibold text-tertiary hover:border-tertiary transition-colors cursor-pointer disabled:opacity-40"
              >
                Undo
              </button>
            )}

            {activeSite && !confirmDelete && (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                aria-label="Delete active website"
                title="Delete website"
                className="w-8 h-8 rounded-lg bg-surface-container-low border border-outline-variant text-on-surface-variant hover:text-error hover:border-error flex items-center justify-center transition-colors cursor-pointer"
              >
                <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                  delete
                </span>
              </button>
            )}

            {activeSite && confirmDelete && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    onDeleteSite(activeSite.id);
                    setConfirmDelete(false);
                  }}
                  className="h-8 px-2 rounded-lg bg-error text-on-error text-[11px] font-semibold cursor-pointer"
                >
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="h-8 px-2 rounded-lg bg-surface-container-high text-on-surface-variant text-[11px] cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        )}

        {renderPromptBar(false)}

        {(errorMessage || micError) && (
          <div className="rounded-lg border border-error/40 bg-error-container/30 px-3 py-2 text-[11px] text-error">
            {errorMessage || micError}
          </div>
        )}

        {summaryMessage && !errorMessage && (
          <div className="rounded-lg border border-secondary/30 bg-secondary-container/20 px-3 py-2 text-[11px] text-secondary">
            {summaryMessage}
          </div>
        )}

        {activeSite && !creatingNew ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1 bg-surface-container-low border border-outline-variant rounded-lg p-0.5">
                <button
                  type="button"
                  onClick={() => setViewport('desktop')}
                  className={`h-6 px-2 rounded-md text-[11px] font-semibold transition-colors cursor-pointer ${
                    viewport === 'desktop'
                      ? 'bg-surface-container-highest text-primary'
                      : 'text-on-surface-variant hover:text-on-surface'
                  }`}
                >
                  Desktop
                </button>
                <button
                  type="button"
                  onClick={() => setViewport('mobile')}
                  className={`h-6 px-2 rounded-md text-[11px] font-semibold transition-colors cursor-pointer ${
                    viewport === 'mobile'
                      ? 'bg-surface-container-highest text-primary'
                      : 'text-on-surface-variant hover:text-on-surface'
                  }`}
                >
                  Mobile
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopyHtml()}
                  className="h-7 px-2.5 rounded-md bg-surface-container-low border border-outline-variant text-[11px] font-medium text-on-surface-variant hover:text-on-surface hover:border-outline transition-colors cursor-pointer"
                >
                  {copied ? 'Copied' : 'Copy HTML'}
                </button>
                {downloadHref && (
                  <>
                    <a
                      href={downloadHref}
                      target="_blank"
                      rel="noreferrer"
                      className="h-7 px-2.5 rounded-md bg-surface-container-low border border-outline-variant text-[11px] font-medium text-on-surface-variant hover:text-primary hover:border-primary flex items-center transition-colors"
                    >
                      Open Tab
                    </a>
                    <a
                      href={downloadHref}
                      download={downloadFilename}
                      className="h-7 px-2.5 rounded-md bg-surface-container-low border border-outline-variant text-[11px] font-medium text-on-surface-variant hover:text-primary hover:border-primary flex items-center transition-colors"
                    >
                      Export
                    </a>
                  </>
                )}
              </div>
            </div>

            <div className="relative rounded-xl border border-outline-variant bg-surface-container-lowest overflow-hidden h-[290px] flex justify-center">
              <iframe
                title={activeSite.title}
                sandbox="allow-scripts"
                srcDoc={activeSite.html}
                className={`h-full bg-white transition-all duration-200 ${
                  viewport === 'mobile'
                    ? 'w-[340px] max-w-full border-x border-outline-variant'
                    : 'w-full'
                }`}
              />
              {building && (
                <div className="absolute inset-0 bg-surface-container-lowest/85 backdrop-blur-xs flex flex-col items-center justify-center gap-2">
                  <div className="w-7 h-7 rounded-full border-2 border-primary border-t-transparent animate-spin" />
                  <span className="font-mono text-[11px] text-primary">
                    Updating website...
                  </span>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="relative rounded-xl border border-dashed border-outline-variant bg-surface-container-low p-4 flex flex-col gap-3">
            {building ? (
              <div className="py-10 flex flex-col items-center justify-center gap-2">
                <div className="w-7 h-7 rounded-full border-2 border-primary border-t-transparent animate-spin" />
                <span className="font-mono text-[11px] text-primary">
                  Building your website...
                </span>
              </div>
            ) : (
              <>
                <p className="text-[12px] leading-[18px] text-on-surface-variant">
                  Say <span className="text-on-surface font-medium">"Build a website for..."</span> in Gemini Live or tap <span className="text-primary font-medium">Speak Build</span>. Try a quick starter:
                </p>
                <div className="flex flex-col gap-1.5">
                  {[
                    'Modern portfolio for a YouTube filmmaker with dark aesthetic and booking form',
                    'Specialty coffee roaster storefront with menu tabs and tasting notes',
                    'Clean SaaS launch page for an AI productivity app with pricing toggle',
                  ].map((idea) => (
                    <button
                      key={idea}
                      type="button"
                      onClick={() => dispatchCommand(idea)}
                      className="text-left px-3 py-2 rounded-lg bg-surface-container border border-outline-variant text-[11px] text-on-surface-variant hover:text-primary hover:border-primary/50 transition-colors cursor-pointer"
                    >
                      {idea}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {expanded && activeSite && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Fullscreen Website Studio: ${activeSite.title}`}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="w-full max-w-6xl h-[88vh] bg-surface-container border border-outline-variant rounded-2xl flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-outline-variant flex flex-wrap items-center justify-between gap-3 bg-surface-container-low">
              <div className="flex items-center gap-3 min-w-0">
                <span className="material-symbols-outlined text-primary text-[20px]" aria-hidden="true">
                  web
                </span>
                <div className="min-w-0">
                  <h3 className="font-title text-[15px] font-semibold text-on-surface truncate">
                    {activeSite.title}
                  </h3>
                  <p className="font-mono text-[11px] text-on-surface-variant truncate">
                    Say an edit or type below to modify this site live
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1 bg-surface-container border border-outline-variant rounded-lg p-0.5">
                  <button
                    type="button"
                    onClick={() => setViewport('desktop')}
                    className={`h-7 px-2.5 rounded-md text-[11px] font-semibold cursor-pointer ${
                      viewport === 'desktop'
                        ? 'bg-surface-container-highest text-primary'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    Desktop
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewport('mobile')}
                    className={`h-7 px-2.5 rounded-md text-[11px] font-semibold cursor-pointer ${
                      viewport === 'mobile'
                        ? 'bg-surface-container-highest text-primary'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    Mobile
                  </button>
                </div>

                {activeSite.previousHtml && (
                  <button
                    type="button"
                    onClick={() => onUndoEdit(activeSite.id)}
                    disabled={building}
                    className="h-8 px-3 rounded-lg bg-surface-container border border-outline-variant text-[12px] font-semibold text-tertiary hover:border-tertiary cursor-pointer disabled:opacity-40"
                  >
                    Undo Edit
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void handleCopyHtml()}
                  className="h-8 px-3 rounded-lg bg-surface-container border border-outline-variant text-[12px] font-medium text-on-surface hover:border-primary cursor-pointer"
                >
                  {copied ? 'Copied HTML' : 'Copy HTML'}
                </button>

                {downloadHref && (
                  <a
                    href={downloadHref}
                    download={downloadFilename}
                    className="h-8 px-3 rounded-lg bg-surface-container border border-outline-variant text-[12px] font-medium text-on-surface hover:border-primary flex items-center"
                  >
                    Download .html
                  </a>
                )}

                <button
                  type="button"
                  onClick={() => setExpanded(false)}
                  aria-label="Close fullscreen preview"
                  className="w-8 h-8 rounded-lg bg-surface-container border border-outline-variant text-on-surface-variant hover:text-on-surface flex items-center justify-center cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    close
                  </span>
                </button>
              </div>
            </div>

            <div className="px-5 py-3 border-b border-outline-variant bg-surface-container">
              {renderPromptBar(true)}
            </div>

            <div className="relative flex-1 bg-surface-container-lowest flex justify-center overflow-hidden p-3">
              <iframe
                title={`${activeSite.title} fullscreen`}
                sandbox="allow-scripts"
                srcDoc={activeSite.html}
                className={`h-full rounded-lg bg-white transition-all duration-200 ${
                  viewport === 'mobile'
                    ? 'w-[375px] max-w-full border border-outline-variant'
                    : 'w-full'
                }`}
              />
              {building && (
                <div className="absolute inset-0 bg-surface-container-lowest/85 backdrop-blur-xs flex flex-col items-center justify-center gap-2">
                  <div className="w-8 h-8 rounded-full border-2 border-primary border-t-transparent animate-spin" />
                  <span className="font-mono text-[12px] text-primary">
                    Applying voice changes to {activeSite.title}...
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
