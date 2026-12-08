"use client";

import React, {
  useState,
  useMemo,
  useCallback,
  useRef,
  useEffect,
  use,
} from "react";
import { useForm, FormProvider } from "react-hook-form";
import CDIELTSLayout from "@/components/ielts/layout/CDIELTSLayout";
import { SectionIntroCard } from "@/components/ielts/SectionIntroCard";
import { BreakOverlay } from "@/components/ielts/BreakOverlay";
import { CancelledModal } from "@/components/ielts/take-test/CancelledModal";
import { OfflineBanner } from "@/components/ielts/take-test/OfflineBanner";
import { subscribeToSessionCancelled } from "@/lib/sse/sessionEvents";
import type { MapSection } from "@/components/ielts/layout/QuestionMap";
import ReadingPassage from "@/components/ielts/ReadingPassage";
import type { PassageHighlight } from "@/components/ielts/ReadingPassage";

/** Shared empty list so "no highlights" keeps a stable identity across renders. */
const NO_HIGHLIGHTS: PassageHighlight[] = [];
import type {
  AddHighlightOptions,
  HighlightContainer,
  OpenNoteEditorPayload,
} from "@/components/ielts/layout/CDIELTSLayout";
import type { HighlightColor } from "@/components/ielts/tools/FloatingToolbar";
import GroupDispatcher from "@/components/ielts/groups/GroupDispatcher";
import { countWords } from "@/lib/utils";
import { api } from "@/lib";
import { Loader2, CheckCircle2 } from "lucide-react";
import { toast } from "react-toastify";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import { useMockExamStore } from "@/lib/stores/mock-exam-store";
import { useExamCodeStore } from "@/lib/stores/exam-code-store";
import {
  useExamStore,
  formValuesToAnswers,
  answersToFormValues,
  saveSectionToStorage,
  loadAllSectionsFromStorage,
  splitAnswersBySection,
} from "@/lib/stores/exam-store";
import { wipeExamData } from "@/lib/exam-storage";

import type {
  BackendQuestion,
  BackendQuestionGroup,
  ContentResponseMeta,
  SectionContent,
  SectionId,
  SectionTab,
  ContentResponse,
} from "@/types/ielts-simulation";
import { normalizeContentResponse } from "@/lib/ielts-test-normalizer";
import { prepareSpeakingHandoff } from "@/lib/speaking/handoff";

// Fixed break between skills (Listening→Reading, Reading→Writing). This one stays
// static/client-side; every other duration (section time, post-audio Listening
// review window) is provided by the backend content API.
const SECTION_BREAK_SECONDS = 120;

// Shared so a section with no flags yet returns the same object every render.
const EMPTY_REVIEW: Set<number> = new Set<number>();

const DEBUG =
  process.env.NODE_ENV === "development" ||
  process.env.NEXT_PUBLIC_IELTS_DEBUG === "true";
function debugLog(tag: string, payload?: Record<string, unknown>) {
  if (DEBUG) console.log(`[IELTS ${tag}]`, payload ?? "");
}

type PageProps = {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

// ─── Debounce hook ──────────────────────────────────────────────────────────
function useDebounce<T>(value: T, delay: number): T {
  const [debouncedValue, setDebouncedValue] = useState<T>(value);
  useEffect(() => {
    const handler = setTimeout(() => setDebouncedValue(value), delay);
    return () => clearTimeout(handler);
  }, [value, delay]);
  return debouncedValue;
}

// ─── Task 1 chart: hover to magnify, click for full screen ─────────────────
// Kept in the page rather than opened in a new tab: leaving the tab counts as
// a proctoring event.
function ZoomableImage({ src, alt }: { src: string; alt: string }) {
  const [origin, setOrigin] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);

  return (
    <>
      <div
        className="overflow-hidden rounded cursor-zoom-in"
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const x = ((e.clientX - r.left) / r.width) * 100;
          const y = ((e.clientY - r.top) / r.height) * 100;
          setOrigin(`${x}% ${y}%`);
        }}
        onMouseLeave={() => setOrigin(null)}
        onClick={() => setOpen(true)}
      >
        <img
          src={src}
          alt={alt}
          className="w-full h-auto"
          style={origin ? { transform: "scale(2)", transformOrigin: origin } : undefined}
        />
      </div>
      <p className="mt-2 text-[11px] text-ink/60">
        Томруулах бол хулганаа зураг дээр аваачна уу · дарвал бүтэн дэлгэцээр харна
      </p>
      {open && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-4 cursor-zoom-out"
          onClick={() => setOpen(false)}
        >
          <img
            src={src}
            alt={alt}
            className="max-h-full max-w-full rounded bg-white object-contain"
          />
        </div>
      )}
    </>
  );
}

// ─── Helper: fetch content from student endpoint ───────────────────────────
async function fetchSectionContent(
  attemptId: string,
  section?: string,
): Promise<ContentResponse> {
  const url = section
    ? `/api/student/ielts/test/${attemptId}/content?section=${section}`
    : `/api/student/ielts/test/${attemptId}/content`;
  const res = await api.get(url);
  return normalizeContentResponse(res.data as ContentResponse);
}

const tabOf = (section: string): SectionTab =>
  section.toUpperCase() as SectionTab;

const SECTION_LABEL: Record<SectionId, string> = {
  listening: "Listening",
  reading: "Reading",
  writing: "Writing",
  speaking: "Speaking",
};

/**
 * What a test contains when the backend doesn't say.
 *
 * Older backends don't return `sections`; every test built before partial tests
 * existed is these three in this order, so that is the safe assumption.
 */
const LEGACY_SECTION_ORDER: SectionId[] = ["listening", "reading", "writing"];

// ─── Main Page Component ─────────────────────────────────────────────────────
export default function IeltsTakeTestPage(props: PageProps) {
  const params = use(props.params);
  const router = useRouter();
  const sessionId = useMockExamStore((s) => s.sessionId);
  const setAttempt = useExamCodeStore((s) => s.setAttempt);
  const examCode = useExamCodeStore((s) => s.examCode);
  const deviceToken = useExamCodeStore((s) => s.deviceToken);
  const setDeviceToken = useExamCodeStore((s) => s.setDeviceToken);
  const [cancelledReason, setCancelledReason] = useState<string | null>(null);

  // ── Core state ──────────────────────────────────────────────────────────────
  const [contentMeta, setContentMeta] = useState<ContentResponseMeta | null>(
    null,
  );
  const [sectionContent, setSectionContent] = useState<SectionContent | null>(
    null,
  );
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isStarted, setIsStarted] = useState(false);
  const [isFinished, setIsFinished] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [sectionTimerSeconds, setSectionTimerSeconds] = useState<number>(0);
  const [pendingSectionIntro, setPendingSectionIntro] = useState<{
    section: SectionId;
    duration: number;
  } | null>(null);
  // Fixed break shown between skills (Listening→Reading, Reading→Writing). While
  // true, the next section has not loaded yet, so no section timer is running.
  const [onBreak, setOnBreak] = useState(false);
  // Which skill the break follows — shown on the break screen.
  const [finishedSectionLabel, setFinishedSectionLabel] = useState<string | null>(null);
  // True when take-over claim fails after all retries — shows persistent banner.
  const [tokenClaimFailed, setTokenClaimFailed] = useState(false);
  // True when consecutive batch-submits fail — warns student answers may not be saving.
  const [saveFailing, setSaveFailing] = useState(false);
  const saveFailCountRef = useRef(0);

  // ── Exam UI state ───────────────────────────────────────────────────────────
  const [currentQIndex, setCurrentQIndex] = useState(0);
  const [activeTab, setActiveTab] = useState<SectionTab>("LISTENING");

  // The sections THIS test contains, in sitting order — a test is any
  // combination of the four skills, so "which section is last" is a property of
  // the test rather than always Writing.
  const sectionOrder: SectionId[] =
    contentMeta?.sections?.length ? contentMeta.sections : LEGACY_SECTION_ORDER;
  const currentSectionId = activeTab.toLowerCase() as SectionId;
  const isLastSection =
    sectionOrder[sectionOrder.length - 1] === currentSectionId;

  // Set before a navigation the app itself makes (into Speaking, out to the
  // results). The beforeunload guard reads it and lets that one through.
  const leavingDeliberatelyRef = useRef(false);

  /**
   * Continue the sitting in the speaking interview.
   *
   * The speaking flow keeps its own store and its own axios instance, so the
   * exam session has to be copied over before navigating — otherwise the
   * session page's guard bounces the candidate to `/speaking` and every request
   * goes out unauthenticated. If there is no code to copy, stay put and say so
   * rather than dumping them on a page that will reject them.
   */
  const goToSpeaking = useCallback(() => {
    // The sitting is moving on by our own hand, not by the candidate wandering
    // off, so the unload guard stands down. Should this navigation ever be a
    // full page load — a redeploy mid-sitting leaves the client on a build the
    // router can no longer resolve, and Next falls back to one — the browser
    // would otherwise stop the candidate with "Leave site?" between Writing and
    // their Speaking interview.
    leavingDeliberatelyRef.current = true;
    if (!prepareSpeakingHandoff(params.id)) {
      toast.error("Ярианы шалгалт руу шилжих боломжгүй. Шалгалтын кодоо оруулна уу.");
      router.push("/ielts/mock-exam");
      return;
    }
    router.push(`/speaking/session/${params.id}`);
  }, [params.id, router]);
  const [writingTask, setWritingTask] = useState(1);
  // Review flags belong to a section, not to a number. Question numbers restart
  // at 1 in every section, so one shared set meant a question flagged in
  // Writing came back flagged as question 1 of Listening the moment the
  // candidate looked back at it.
  const [reviewByTab, setReviewByTab] = useState<
    Partial<Record<SectionTab, Set<number>>>
  >({});
  /** Question the navigation bar asked for, scrolled to once its part renders. */
  const [pendingScrollQNum, setPendingScrollQNum] = useState<number | null>(
    null,
  );
  const [flashQuestionNumber, setFlashQuestionNumber] = useState<number | null>(
    null,
  );
  const [highlightsByPassageId, setHighlightsByPassageId] = useState<
    Record<string, PassageHighlight[]>
  >({});
  const [noteEditor, setNoteEditor] = useState<OpenNoteEditorPayload | null>(
    null,
  );
  const passageRef = useRef<HTMLDivElement>(null);
  const timeExpireCalledRef = useRef(false);
  // Sections whose time is up and whose answers the backend has taken. The
  // ten-second safety net below keeps firing while the break overlay is up —
  // after the 2026-09-20 sitting all six candidates were still POSTing their
  // finished Listening paper a full two minutes after it closed. Those writes
  // can no longer change anything, and two of them landing together is what
  // made the batch saves collide.
  const closedSectionsRef = useRef<Set<string>>(new Set());
  const contentLoadFailCount = useRef(0);
  // Keeps the periodic backend sync from auto-advancing sections while the
  // between-section break overlay is showing.
  const onBreakRef = useRef(false);
  // Wall-clock time when the break started — used to compensate the next
  // section's timer, since the backend counts down during the break too.
  const breakStartMsRef = useRef<number | null>(null);
  // The section finish-section was last called for. The transition uses it to
  // tell "the backend hasn't recorded the finish yet" apart from "this really
  // is the current section", so a completed section is never reopened.
  const justFinishedSectionRef = useRef<SectionId | null>(null);

  // ── Form ────────────────────────────────────────────────────────────────────
  const methods = useForm<Record<string, unknown>>({ defaultValues: {} });
  const watchAll = methods.watch();
  // Tighter debounce so at most a few hundred ms of typing can be in flight.
  // Combined with the visibilitychange + beforeunload flush below, this makes
  // it very hard to lose answers even when the section ends abruptly.
  const debouncedWatchAll = useDebounce(watchAll, 500);
  const prevSubmittedRef = useRef<string>("");
  // Per Writing task, the text the server last accepted. Typing in one task
  // used to re-send both on every pause (~2 requests a second per candidate);
  // an unchanged task is now skipped.
  const savedWritingRef = useRef<Record<string, string>>({});

  const sectionStorageKey = `ielts-current-section-${params.id}`;
  const writingTaskStorageKey = `lever-exam-${params.id}-writing-active-task`;
  const currentQIndexStorageKey = `ielts-current-q-${params.id}`;

  const setCurrentExamId = useExamStore((s) => s.setCurrentExamId);
  const setAnswersInStore = useExamStore((s) => s.setAnswers);
  const getAnswersFromStore = useExamStore((s) => s.getAnswers);
  const setHighlightsInStore = useExamStore((s) => s.setHighlights);
  const getHighlightsFromStore = useExamStore((s) => s.getHighlights);
  const hasHydrated = useExamStore((s) => s._hasHydrated);

  const examId = params.id != null ? String(params.id) : "";

  // ── Section mappers for localStorage split ────────────────────────────────
  const sectionMappers = useMemo(() => {
    const idToSectionMap = new Map<string, string>();
    if (sectionContent?.type === "listening") {
      sectionContent.sections.forEach((sec, idx) => {
        sec.questions?.forEach((q) => {
          idToSectionMap.set(q.id, `listening-section${idx + 1}`);
        });
      });
    }
    if (sectionContent?.type === "reading") {
      sectionContent.passages.forEach((p, idx) => {
        p.questions?.forEach((q) => {
          idToSectionMap.set(q.id, `reading-section${idx + 1}`);
        });
      });
    }
    const idToSection = (id: string) => idToSectionMap.get(id) ?? null;
    const gapNumToSection = (n: number) => {
      if (n <= 10) return "listening-section1";
      if (n <= 20) return "listening-section2";
      if (n <= 30) return "listening-section3";
      return "listening-section4";
    };
    return { idToSection, gapNumToSection };
  }, [sectionContent]);

  // ── Set current exam id for Zustand exam store ─
  useEffect(() => {
    if (examId) setCurrentExamId(examId);
    return () => setCurrentExamId(null);
  }, [examId, setCurrentExamId]);

  // ── SSE: listen for session-cancelled ──────────────────────────────────────
  useEffect(() => {
    if (!sessionId || !examCode) return;
    return subscribeToSessionCancelled(sessionId, examCode, (data) => {
      setCancelledReason(data.reason ?? null);
    });
  }, [sessionId, examCode]);

  // ── Claim a device token for this attempt (with retry) ───────────────────
  // Submit/batch endpoints require X-Device-Token; without it every save
  // returns 400 MISSING_X_DEVICE_TOKEN and answers are silently dropped.
  // Retry up to 5 times with backoff so a transient network hiccup (or the
  // student switching computers mid-exam) doesn't silently drop all answers.
  useEffect(() => {
    if (!params.id || !examCode || deviceToken) return;
    let cancelled = false;
    let attempt = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];

    const claim = async () => {
      attempt++;
      try {
        const resp = await api.post(
          `/api/student/ielts/attempt/${params.id}/take-over`,
          {},
        );
        const token: string | undefined = resp.data?.device_token;
        if (cancelled) return;
        if (token) {
          setDeviceToken(token);
          setTokenClaimFailed(false);
        } else {
          scheduleRetry();
        }
      } catch (err) {
        debugLog("device-token claim failed", { error: String(err), attempt });
        if (!cancelled) scheduleRetry();
      }
    };

    const scheduleRetry = () => {
      if (attempt >= 5) {
        if (!cancelled) setTokenClaimFailed(true);
        return;
      }
      // 2s, 4s, 6s, 8s backoff
      const delay = Math.min(2000 * attempt, 8000);
      timers.push(setTimeout(claim, delay));
    };

    claim();

    return () => {
      cancelled = true;
      timers.forEach(clearTimeout);
    };
  }, [params.id, examCode, deviceToken, setDeviceToken]);

  // ── 1) Fetch content directly using attempt_id — no my-sessions polling needed ─
  useEffect(() => {
    if (!params.id) return;
    let cancelled = false;
    let pollId: ReturnType<typeof setInterval> | null = null;

    const loadContent = async () => {
      try {
        // A test contains any combination of skills, so there is no section we
        // can assume is first — asking for "listening" on a Reading-and-Writing
        // test is now a 400, which this loop would read as "not started yet"
        // and poll on forever. So: resume the section we last stored, otherwise
        // ask for the overview and let the backend name the section.
        const savedSection =
          typeof window !== "undefined"
            ? sessionStorage.getItem(sectionStorageKey)?.toLowerCase()
            : null;

        let response = await fetchSectionContent(
          params.id,
          savedSection || undefined,
        );

        if (cancelled) return;

        if (response.current_section === "completed") {
          setIsFinished(true);
          setIsLoading(false);
          setContentMeta(response);
          return;
        }

        // Reloaded (or resumed) while the speaking interview is the current
        // section — that runs on its own route, so hand over rather than
        // trying to render it inside the written-paper layout.
        if (response.current_section === "speaking") {
          if (pollId) {
            clearInterval(pollId);
            pollId = null;
          }
          goToSpeaking();
          return;
        }

        // Overview only, or the stored section was stale — fetch the section
        // the backend says the candidate is actually on.
        if (response.current_section !== savedSection || !response.content) {
          response = await fetchSectionContent(
            params.id,
            response.current_section,
          );
          if (cancelled) return;
        }

        const section = response.current_section;
        const tab = tabOf(section);

        setContentMeta(response);
        setSectionContent(response.content ?? null);
        setSectionTimerSeconds(response.section_time_remaining_seconds);
        setPendingSectionIntro({
          section: section as SectionId,
          duration: (response.content?.duration_minutes ?? 0) * 60,
        });
        setActiveTab(tab);
        setIsStarted(true);
        setIsLoading(false);
        contentLoadFailCount.current = 0;

        // Stop polling once content loaded
        if (pollId) {
          clearInterval(pollId);
          pollId = null;
        }

        debugLog("Content loaded", {
          section,
          timeRemaining: response.section_time_remaining_seconds,
        });
      } catch (err: unknown) {
        if (cancelled) return;
        contentLoadFailCount.current += 1;

        // If exam not started yet or attempt not found, keep polling
        const status = (err as { response?: { status?: number } })?.response
          ?.status;
        if (status === 400 || status === 404) {
          debugLog("Exam not ready yet, polling...", {
            failCount: contentLoadFailCount.current,
          });
          // After many failures, redirect
          if (contentLoadFailCount.current >= 60) {
            router.push("/ielts/mock-exam");
          }
          return; // interval will retry
        }

        // Actual error
        console.error("Failed to fetch content:", err);
        setError(
          "Failed to load exam data. Please try again or contact support.",
        );
        setIsLoading(false);
      }
    };

    loadContent();
    // Poll every 1s until content loads (handles waiting for admin to start)
    pollId = setInterval(loadContent, 1000);

    return () => {
      cancelled = true;
      if (pollId) clearInterval(pollId);
    };
  }, [params.id, retryKey, router]);

  // ── 2) Periodic timer sync (every 30s) to keep timer accurate ─
  useEffect(() => {
    // Pause sync entirely during the between-section break: the next section
    // hasn't loaded, and we don't want the backend to auto-advance past it.
    if (!isStarted || isFinished || !params.id || onBreak) return;
    const interval = setInterval(async () => {
      try {
        const overview = await fetchSectionContent(params.id);
        if (overview.current_section === "completed") {
          setIsFinished(true);
          return;
        }
        // Only sync timer if still on same section
        const currentTab = overview.current_section.toUpperCase();
        if (currentTab === activeTab) {
          setSectionTimerSeconds(overview.section_time_remaining_seconds);
        } else {
          // Backend says we should be on a different section — reload
          const section = overview.current_section;
          if (section === "speaking") {
            goToSpeaking();
            return;
          }
          const response = await fetchSectionContent(params.id, section);
          setContentMeta(response);
          setSectionContent(response.content ?? null);
          setSectionTimerSeconds(response.section_time_remaining_seconds);
          setPendingSectionIntro({
            section: section as SectionId,
            duration: response.section_time_remaining_seconds,
          });
          setActiveTab(tabOf(section));
          setCurrentQIndex(0);
          timeExpireCalledRef.current = false;
        }
      } catch {
        /* ignore sync failures */
      }
    }, 30000);
    return () => clearInterval(interval);
  }, [isStarted, isFinished, params.id, activeTab, onBreak, router]);

  // ── Persist current section + question index ─
  useEffect(() => {
    if (!params.id || typeof window === "undefined" || !isStarted) return;
    sessionStorage.setItem(sectionStorageKey, activeTab);
    sessionStorage.setItem(currentQIndexStorageKey, String(currentQIndex));
  }, [
    activeTab,
    currentQIndex,
    params.id,
    sectionStorageKey,
    currentQIndexStorageKey,
    isStarted,
  ]);

  // ── Restore answers from localStorage ─
  const [answersRestored, setAnswersRestored] = useState(false);
  const restoredForExamRef = useRef<string | null>(null);

  useEffect(() => {
    setAnswersRestored(false);
    restoredForExamRef.current = null;
  }, [examId]);

  useEffect(() => {
    if (!sectionContent || !examId) return;
    if (typeof window === "undefined") return;
    // Wait for the persisted Zustand store to hydrate before restoring — otherwise
    // getHighlightsFromStore returns {} and we mark the exam "restored", leaving
    // saved highlights orphaned for the rest of the session.
    if (!hasHydrated) return;
    if (restoredForExamRef.current === examId) return;
    restoredForExamRef.current = examId;

    let stored = loadAllSectionsFromStorage(examId);
    if (Object.keys(stored).length === 0) stored = getAnswersFromStore(examId);
    const storedHighlights = getHighlightsFromStore(examId);

    requestAnimationFrame(() => {
      // Collect server-side saved answers as baseline (lower priority).
      const serverAnswers: Record<string, string> = {};
      if (sectionContent.type === "listening") {
        for (const sec of sectionContent.sections) {
          for (const q of sec.questions) {
            const v = q.saved_answer?.text_answer ?? q.saved_answer?.answer;
            if (v) serverAnswers[`questions.${q.id}.answer`] = v;
          }
        }
      } else if (sectionContent.type === "reading") {
        for (const p of sectionContent.passages) {
          for (const q of p.questions) {
            const v = q.saved_answer?.text_answer ?? q.saved_answer?.answer;
            if (v) serverAnswers[`questions.${q.id}.answer`] = v;
          }
        }
      } else if (sectionContent.type === "writing") {
        for (const task of sectionContent.tasks) {
          if (task.saved_answer?.content) {
            serverAnswers[`writing_task_${task.task_number}`] = task.saved_answer.content;
          }
        }
      }

      // localStorage/Zustand wins over server (it's more recent).
      const merged: Record<string, string> = { ...serverAnswers, ...stored };

      if (Object.keys(merged).length > 0) {
        // reset sets default values for inputs not yet mounted (future passage navigations).
        const formValues = answersToFormValues(merged);
        methods.reset(formValues);
        // setValue updates already-mounted inputs (select, radio, text).
        Object.entries(merged).forEach(([key, value]) => {
          methods.setValue(
            key as string & keyof Record<string, unknown>,
            value,
            { shouldDirty: false },
          );
        });
      }

      if (Object.keys(storedHighlights).length > 0) {
        setHighlightsByPassageId(
          storedHighlights as Record<string, PassageHighlight[]>,
        );
      }
      if (typeof window !== "undefined") {
        const saved = localStorage.getItem(writingTaskStorageKey);
        const task = saved === "2" ? 2 : 1;
        setWritingTask(task);
      }
      setAnswersRestored(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    sectionContent,
    examId,
    hasHydrated,
    getAnswersFromStore,
    getHighlightsFromStore,
    writingTaskStorageKey,
  ]);

  // ── Save answers to localStorage on change ─
  useEffect(() => {
    if (!examId || !answersRestored || !sectionContent || isFinished) return;
    setCurrentExamId(examId);
    const flat = formValuesToAnswers(watchAll as Record<string, unknown>);
    if (Object.keys(flat).length === 0) return;
    setAnswersInStore(flat);
    const bySection = splitAnswersBySection(
      flat,
      sectionMappers.idToSection,
      sectionMappers.gapNumToSection,
    );
    Object.entries(bySection).forEach(([sectionKey, answers]) => {
      if (Object.keys(answers).length > 0) {
        saveSectionToStorage(examId, sectionKey, answers);
      }
    });
  }, [
    watchAll,
    examId,
    answersRestored,
    sectionContent,
    isFinished,
    sectionMappers,
    setCurrentExamId,
    setAnswersInStore,
  ]);

  // ── Derived data ────────────────────────────────────────────────────────────
  const allQuestions = useMemo((): BackendQuestion[] => {
    if (!sectionContent) return [];
    if (sectionContent.type === "reading") {
      return sectionContent.passages.flatMap((p) => p.questions) || [];
    }
    if (sectionContent.type === "listening") {
      return sectionContent.sections.flatMap((s) => s.questions) || [];
    }
    return [];
  }, [sectionContent]);

  const listeningSections = useMemo(
    () => (sectionContent?.type === "listening" ? sectionContent.sections : []),
    [sectionContent],
  );
  const listeningQuestionCount = useMemo(
    () => listeningSections.flatMap((s) => s.questions).length,
    [listeningSections],
  );
  const readingPassages = useMemo(
    () => (sectionContent?.type === "reading" ? sectionContent.passages : []),
    [sectionContent],
  );
  const isListeningTabbed =
    activeTab === "LISTENING" &&
    (listeningSections.length >= 4 || listeningQuestionCount === 40);
  const isReadingTabbed =
    activeTab === "READING" && readingPassages.length >= 2;

  const sections = useMemo((): MapSection[] => {
    if (!sectionContent) return [];
    if (activeTab === "READING" && sectionContent.type === "reading") {
      return sectionContent.passages.map((p) => {
        const qs = p.questions;
        if (qs.length === 0) return { title: p.title, start: 1, end: 1 };
        const nums = qs.map((q) => q.question_number);
        return {
          title: p.title,
          start: Math.min(...nums),
          end: Math.max(...nums),
        };
      });
    }
    if (activeTab === "LISTENING" && sectionContent.type === "listening") {
      const listSections = sectionContent.sections;
      const fromData = listSections.map((s) => {
        const qs = s.questions;
        if (qs.length === 0) return { title: s.title ?? "", start: 1, end: 1 };
        const nums = qs.map((q) => q.question_number);
        return {
          title: s.title ?? "",
          start: Math.min(...nums),
          end: Math.max(...nums),
        };
      });
      if (listSections.length === 4) {
        const needFourParts =
          listeningQuestionCount === 40 ||
          fromData.some((p, i) => i === 3 && p.end - p.start + 1 < 10);
        if (needFourParts) {
          return [
            fromData[0]?.end >= fromData[0]?.start
              ? fromData[0]
              : { title: "Section 1", start: 1, end: 10 },
            fromData[1]?.end >= fromData[1]?.start
              ? fromData[1]
              : { title: "Section 2", start: 11, end: 20 },
            fromData[2]?.end >= fromData[2]?.start
              ? fromData[2]
              : { title: "Section 3", start: 21, end: 30 },
            fromData[3]?.end >= fromData[3]?.start &&
            fromData[3].end - fromData[3].start + 1 >= 10
              ? fromData[3]
              : {
                  title: fromData[3]?.title || "Section 4",
                  start: 31,
                  end: 40,
                },
          ];
        }
      }
      if (listeningQuestionCount === 40 && fromData.length < 4) {
        return [
          { title: "Section 1", start: 1, end: 10 },
          { title: "Section 2", start: 11, end: 20 },
          { title: "Section 3", start: 21, end: 30 },
          { title: "Section 4", start: 31, end: 40 },
        ];
      }
      return fromData;
    }
    return [];
  }, [activeTab, sectionContent, listeningQuestionCount]);

  const listeningPartIndex = useMemo(() => {
    if (!isListeningTabbed) return 0;
    const fromData = listeningSections.map((s) => {
      const qs = s.questions;
      if (qs.length === 0) return { start: 1, end: 1 };
      const nums = qs.map((q) => q.question_number);
      return { start: Math.min(...nums), end: Math.max(...nums) };
    });
    const displayParts =
      listeningSections.length === 4
        ? [
            fromData[0]?.end >= fromData[0]?.start
              ? fromData[0]
              : { start: 1, end: 10 },
            fromData[1]?.end >= fromData[1]?.start
              ? fromData[1]
              : { start: 11, end: 20 },
            fromData[2]?.end >= fromData[2]?.start
              ? fromData[2]
              : { start: 21, end: 30 },
            fromData[3]?.end - fromData[3]?.start + 1 >= 10
              ? fromData[3]!
              : { start: 31, end: 40 },
          ]
        : listeningQuestionCount === 40 && listeningSections.length < 4
          ? [
              { start: 1, end: 10 },
              { start: 11, end: 20 },
              { start: 21, end: 30 },
              { start: 31, end: 40 },
            ]
          : fromData;
    const idx = displayParts.findIndex(
      (p) => currentQIndex + 1 >= p.start && currentQIndex + 1 <= p.end,
    );
    return idx >= 0 ? idx : 0;
  }, [
    isListeningTabbed,
    listeningSections,
    listeningQuestionCount,
    currentQIndex,
  ]);

  const readingPartIndex = useMemo(() => {
    if (!isReadingTabbed || sections.length === 0) return 0;
    const idx = sections.findIndex(
      (s) => currentQIndex + 1 >= s.start && currentQIndex + 1 <= s.end,
    );
    return idx >= 0 ? idx : 0;
  }, [isReadingTabbed, sections, currentQIndex]);

  const activePartIndex =
    activeTab === "LISTENING"
      ? listeningPartIndex
      : activeTab === "READING"
        ? readingPartIndex
        : undefined;

  /** Question groups for the currently active section/passage */
  const groupsToShow = useMemo((): BackendQuestionGroup[] => {
    if (activeTab === "LISTENING" && sectionContent?.type === "listening") {
      const sec = sectionContent.sections[listeningPartIndex];
      if (sec?.question_groups?.length) return sec.question_groups;
      if (sec?.questions?.length) {
        return [
          {
            id: `synth-${sec.id}`,
            layout_type: "NONE",
            title: null,
            instructions: sec.instructions || null,
            word_limit: null,
            word_limit_text: null,
            number_allowed: true,
            layout_data: null,
            image_url: null,
            image_alt_text: null,
            options_pool: null,
            questions: sec.questions,
          },
        ];
      }
      return [];
    }
    if (activeTab === "READING" && sectionContent?.type === "reading") {
      const passage = sectionContent.passages[readingPartIndex];
      if (passage?.question_groups?.length) return passage.question_groups;
      if (passage?.questions?.length) {
        return [
          {
            id: `synth-${passage.id}`,
            layout_type: "NONE",
            title: null,
            instructions: null,
            word_limit: null,
            word_limit_text: null,
            number_allowed: true,
            layout_data: null,
            image_url: null,
            image_alt_text: null,
            options_pool: null,
            questions: passage.questions,
          },
        ];
      }
      return [];
    }
    return [];
  }, [activeTab, sectionContent, listeningPartIndex, readingPartIndex]);

  /** True when a group in the active section already renders `text` as its
   *  title or instructions — used to avoid showing the section-level
   *  instruction (and its label box) a second time. */
  const isInstructionShownInGroups = useCallback(
    (text?: string | null): boolean => {
      const norm = (s?: string | null) =>
        (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
      const t = norm(text);
      if (!t) return false;
      return groupsToShow.some(
        (g) => norm(g.instructions) === t || norm(g.title) === t,
      );
    },
    [groupsToShow],
  );

  const activePassage = useMemo(() => {
    if (
      activeTab === "READING" &&
      sectionContent?.type === "reading" &&
      sectionContent.passages.length
    ) {
      const passages = sectionContent.passages;
      const idx =
        isReadingTabbed && sections.length
          ? readingPartIndex
          : passages.findIndex((p) =>
              p.questions.some((q) => q.question_number === currentQIndex + 1),
            );
      const partIdx = idx >= 0 ? idx : 0;
      return passages[partIdx] ?? passages[0];
    }
    return null;
  }, [
    activeTab,
    currentQIndex,
    sectionContent,
    isReadingTabbed,
    sections.length,
    readingPartIndex,
  ]);

  // Currently visible listening section — highlights/notes are keyed per section
  // so they persist and reload correctly when the student changes parts.
  const activeListeningSection = useMemo(() => {
    if (activeTab === "LISTENING" && sectionContent?.type === "listening") {
      return sectionContent.sections[listeningPartIndex] ?? null;
    }
    return null;
  }, [activeTab, sectionContent, listeningPartIndex]);

  // Storage key for highlights on the questions/listening panel (CSS Highlight API).
  const questionsHighlightKey = useMemo((): string | null => {
    if (activeTab === "READING" && activePassage) return `q-${activePassage.id}`;
    if (activeTab === "LISTENING" && activeListeningSection)
      return `ql-${activeListeningSection.id}`;
    return null;
  }, [activeTab, activePassage, activeListeningSection]);

  const answeredSet = useMemo(() => {
    const answered = new Set<number>();
    if (!watchAll || !sectionContent) return answered;

    if (watchAll.questions && typeof watchAll.questions === "object") {
      Object.entries(watchAll.questions as Record<string, unknown>).forEach(
        ([id, qObj]) => {
          const obj = qObj as Record<string, unknown>;
          const hasAnyAnswer = Object.values(obj ?? {}).some((value) => {
            if (value === undefined || value === null) return false;
            if (typeof value === "string") return value.trim() !== "";
            if (Array.isArray(value)) return value.length > 0;
            return true;
          });
          if (hasAnyAnswer) {
            const q = allQuestions.find((item) => item.id === id);
            if (q) answered.add(q.question_number);
          }
        },
      );
    }

    Object.keys(watchAll).forEach((key) => {
      if (key === "questions" || key.startsWith("writing_task")) return;
      const value = watchAll[key];
      if (value === undefined || value === null) return;
      const isNonEmpty =
        typeof value === "string"
          ? value.trim() !== ""
          : Array.isArray(value)
            ? value.length > 0
            : false;
      if (!isNonEmpty) return;
      if (key.startsWith("gap_")) {
        const rest = key.replace("gap_", "");
        const num = parseInt(rest.split("_")[0], 10);
        if (Number.isFinite(num)) answered.add(num);
        return;
      }
      const q = allQuestions.find((item) => item.id === key);
      if (q) answered.add(q.question_number);
    });

    return answered;
  }, [watchAll, allQuestions, sectionContent]);

  const isWritingTaskAnswered = useCallback(
    (taskNum: number) => {
      const key = `writing_task_${taskNum}`;
      const val = watchAll[key];
      return typeof val === "string" && val.trim().length > 0;
    },
    [watchAll],
  );

  const getWordCount = (text: string = "") => countWords(text);

  const activeWritingPrompt = useMemo(
    () =>
      sectionContent?.type === "writing"
        ? sectionContent.tasks.find((t) => t.task_number === writingTask)
        : null,
    [writingTask, sectionContent],
  );

  const timerInitialSeconds = sectionTimerSeconds;
  const reviewSet = reviewByTab[activeTab] ?? EMPTY_REVIEW;
  const layoutMode = activeTab === "LISTENING" ? "SINGLE" : "SPLIT";
  const totalQuestions = allQuestions.length || 40;

  // ── Callbacks ───────────────────────────────────────────────────────────────
  const toggleReview = useCallback(
    (qNum: number) => {
      setReviewByTab((prev) => {
        const next = new Set(prev[activeTab] ?? []);
        if (next.has(qNum)) next.delete(qNum);
        else next.add(qNum);
        return { ...prev, [activeTab]: next };
      });
    },
    [activeTab],
  );

  const handleQuestionClick = useCallback((idx: number) => {
    setCurrentQIndex(idx);
    const qNum = idx + 1;
    setFlashQuestionNumber(qNum);
    setPendingScrollQNum(qNum);
  }, []);

  // A number clicked in the navigation bar can belong to a part that is not on
  // screen: the panel only renders the active part, so the element does not
  // exist until the part switch commits. Hold the target and scroll to it once
  // it is there.
  useEffect(() => {
    if (pendingScrollQNum === null) return;
    const el = document.getElementById(`q-${pendingScrollQNum}`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    setPendingScrollQNum(null);
  }, [pendingScrollQNum, groupsToShow, activePartIndex]);

  useEffect(() => {
    if (flashQuestionNumber === null) return;
    const t = setTimeout(() => setFlashQuestionNumber(null), 600);
    return () => clearTimeout(t);
  }, [flashQuestionNumber]);

  const containerKeyFor = useCallback(
    (container: HighlightContainer): string | null => {
      // Listening has only a questions panel (no passage body).
      if (activeTab === "LISTENING") {
        return activeListeningSection
          ? `ql-${activeListeningSection.id}`
          : null;
      }
      if (!activePassage) return null;
      return container === "questions"
        ? `q-${activePassage.id}`
        : activePassage.id;
    },
    [activeTab, activeListeningSection, activePassage],
  );

  const generateHighlightId = useCallback(() => {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
      return crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }, []);

  const handleAddHighlight = useCallback(
    (
      start: number,
      end: number,
      color: HighlightColor,
      options: AddHighlightOptions,
    ) => {
      if (!examId) return;
      const key = containerKeyFor(options.container);
      if (!key) return;
      setHighlightsByPassageId((prev) => {
        const current = prev[key] || [];
        const newHighlight: PassageHighlight = {
          id: generateHighlightId(),
          start,
          end,
          color,
          note: options.note,
        };
        const nextList = [...current, newHighlight];
        setHighlightsInStore(examId, key, nextList);
        return { ...prev, [key]: nextList };
      });
    },
    [examId, containerKeyFor, generateHighlightId, setHighlightsInStore],
  );

  const handleUpdateNote = useCallback(
    (highlightId: string, note: string, container: HighlightContainer) => {
      if (!examId) return;
      const key = containerKeyFor(container);
      if (!key) return;
      setHighlightsByPassageId((prev) => {
        const current = prev[key] || [];
        const idx = current.findIndex((h) => h.id === highlightId);
        if (idx < 0) return prev;
        const nextList = [...current];
        nextList[idx] = { ...nextList[idx], note };
        setHighlightsInStore(examId, key, nextList);
        return { ...prev, [key]: nextList };
      });
    },
    [examId, containerKeyFor, setHighlightsInStore],
  );

  const handleRemoveHighlight = useCallback(
    (start: number, end: number) => {
      if (!activePassage || !examId) return;
      setHighlightsByPassageId((prev) => {
        const current = prev[activePassage.id] || [];
        const nextList = current.filter(
          (h) => !(h.start === start && h.end === end),
        );
        if (nextList.length === current.length) return prev;
        const next = { ...prev, [activePassage.id]: nextList };
        setHighlightsInStore(examId, activePassage.id, nextList);
        return next;
      });
    },
    [activePassage, examId, setHighlightsInStore],
  );

  // Stable identities: a fresh `[]` on every render would re-apply the CSS
  // Custom Highlight ranges (and re-bind the selection listener) on each
  // keystroke in an answer field.
  const activeQuestionsHighlights = useMemo(
    () =>
      questionsHighlightKey
        ? (highlightsByPassageId[questionsHighlightKey] ?? NO_HIGHLIGHTS)
        : NO_HIGHLIGHTS,
    [questionsHighlightKey, highlightsByPassageId],
  );

  const activePassageHighlights = useMemo(
    () =>
      activePassage
        ? (highlightsByPassageId[activePassage.id] ?? NO_HIGHLIGHTS)
        : NO_HIGHLIGHTS,
    [activePassage, highlightsByPassageId],
  );

  /**
   * Remove every highlight in `container` overlapping [start, end). Used by the
   * toolbar's eraser and by right-clicking a highlight on the questions panel,
   * which — unlike the passage — has no <mark> element to target.
   */
  const handleEraseHighlights = useCallback(
    (start: number, end: number, container: HighlightContainer) => {
      if (!examId) return;
      const key = containerKeyFor(container);
      if (!key) return;
      setHighlightsByPassageId((prev) => {
        const current = prev[key] || [];
        const nextList = current.filter((h) => !(h.start < end && h.end > start));
        if (nextList.length === current.length) return prev;
        setHighlightsInStore(examId, key, nextList);
        return { ...prev, [key]: nextList };
      });
    },
    [examId, containerKeyFor, setHighlightsInStore],
  );

  const handleClearPassageHighlights = useCallback(() => {
    if (!activePassage || !examId) return;
    setHighlightsByPassageId((prev) => {
      const passageKey = activePassage.id;
      const questionsKey = `q-${activePassage.id}`;
      const hasPassage = prev[passageKey]?.length;
      const hasQuestions = prev[questionsKey]?.length;
      if (!hasPassage && !hasQuestions) return prev;
      const next = { ...prev };
      if (hasPassage) {
        next[passageKey] = [];
        setHighlightsInStore(examId, passageKey, []);
      }
      if (hasQuestions) {
        next[questionsKey] = [];
        setHighlightsInStore(examId, questionsKey, []);
      }
      return next;
    });
  }, [activePassage, examId, setHighlightsInStore]);

  const handleOpenPassageNote = useCallback((highlight: PassageHighlight) => {
    if (!highlight.id) return;
    // Try to find the rendered <mark> for this highlight to anchor the editor.
    let anchorRect: DOMRect | null = null;
    if (typeof document !== "undefined" && passageRef.current) {
      const sel = `mark[data-hl-id="${highlight.id}"]`;
      const el = passageRef.current.querySelector<HTMLElement>(sel);
      if (el) anchorRect = el.getBoundingClientRect();
    }
    setNoteEditor({
      highlightId: highlight.id,
      initialNote: highlight.note ?? "",
      color: highlight.color,
      container: "passage",
      anchorRect,
    });
  }, []);

  const handleCloseNoteEditor = useCallback(() => setNoteEditor(null), []);

  // ── Helper: submit current answers ─────────────────────────────────────────
  const submitCurrentAnswers = useCallback(async () => {
    if (closedSectionsRef.current.has(currentSectionId)) return;

    const formValues = methods.getValues() as Record<string, unknown>;
    const attemptId = params.id;

    if (activeTab === "WRITING" && sectionContent?.type === "writing") {
      for (const task of sectionContent.tasks) {
        const key = `writing_task_${task.task_number}`;
        const content = formValues[key];
        if (typeof content === "string" && content.trim().length > 0) {
          const wordCount = countWords(content);
          await api
            .post("/api/student/ielts/test/writing/submit", {
              attempt_id: attemptId,
              task_id: task.id,
              content,
              word_count: wordCount,
            })
            .catch(() => {});
        }
      }
    } else {
      const endpoint =
        activeTab === "LISTENING"
          ? "/api/student/ielts/test/listening/batch"
          : "/api/student/ielts/test/reading/batch";
      const questionsObj = (formValues.questions ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      const sectionQIds = new Set(allQuestions.map((q) => q.id));
      const responses: Array<Record<string, unknown>> = [];
      Object.entries(questionsObj).forEach(([qId, val]) => {
        if (!sectionQIds.has(qId)) return;
        const answer =
          typeof val === "object" && val !== null
            ? (val as Record<string, unknown>).answer
            : val;
        if (answer === undefined || answer === null || answer === "") return;
        responses.push({
          attempt_id: attemptId,
          question_id: qId,
          text_answer: String(answer),
        });
      });
      if (responses.length > 0) {
        await api
          .post(endpoint, { attempt_id: attemptId, responses })
          .catch((err) => {
            debugLog("batch-submit failed", {
              endpoint,
              count: responses.length,
              error: String(err),
            });
          });
      }
    }
  }, [activeTab, currentSectionId, sectionContent, allQuestions, methods, params.id]);

  // ── Helper: transition to next section after finish ────────────────────────
  /**
   * Load whatever section comes after the one that just closed.
   *
   * `justFinished` is the section we just called finish-section for. The
   * backend needs a moment to record that, and until it does the overview
   * still names that section — loading it again would drop the candidate back
   * into a section they have completed, with no way out but a page reload.
   */
  const transitionToNextSection = useCallback(
    async (justFinished?: SectionId) => {
      try {
        let overview = await fetchSectionContent(params.id);

        // Wait for the finish to land, then fall back to this test's own section
        // order rather than reopening the finished section.
        for (
          let i = 0;
          justFinished && overview.current_section === justFinished && i < 4;
          i++
        ) {
          await new Promise((resolve) => setTimeout(resolve, 750));
          overview = await fetchSectionContent(params.id);
        }

        if (overview.current_section === "completed") {
          toast.success("Шалгалт дууслаа!");
          setIsFinished(true);
          if (typeof window !== "undefined") {
            sessionStorage.removeItem(sectionStorageKey);
            sessionStorage.removeItem(currentQIndexStorageKey);
          }
          return;
        }

        let section = overview.current_section;
        if (justFinished && section === justFinished) {
          const idx = sectionOrder.indexOf(justFinished);
          const next = idx >= 0 ? sectionOrder[idx + 1] : undefined;
          if (!next) {
            toast.success("Шалгалт дууслаа!");
            setIsFinished(true);
            if (typeof window !== "undefined") {
              sessionStorage.removeItem(sectionStorageKey);
              sessionStorage.removeItem(currentQIndexStorageKey);
            }
            return;
          }
          debugLog("Backend still on finished section — using test order", {
            justFinished,
            next,
          });
          section = next;
        }

        // Speaking is a different kind of section: a spoken exchange with an
        // examiner, needing the whole viewport for the orb, transcript and mic.
        // It lives at its own route and is entered by navigating there on the
        // same attempt — so a four-skill test still runs as one sitting, the
        // candidate just moves from the written paper to the interview.
        if (section === "speaking") {
          if (typeof window !== "undefined") {
            sessionStorage.removeItem(sectionStorageKey);
            sessionStorage.removeItem(currentQIndexStorageKey);
          }
          goToSpeaking();
          return;
        }

        const response = await fetchSectionContent(params.id, section);

        // Compensate for backend counting down during the frontend break.
        // The backend starts the next section timer when finish-section is called,
        // so we add back however many seconds the break actually lasted.
        const breakElapsed =
          breakStartMsRef.current != null
            ? Math.round((Date.now() - breakStartMsRef.current) / 1000)
            : 0;
        breakStartMsRef.current = null;
        const compensatedTimer =
          response.section_time_remaining_seconds + breakElapsed;

        setContentMeta(response);
        setSectionContent(response.content ?? null);
        setSectionTimerSeconds(compensatedTimer);
        setPendingSectionIntro({
          section: section as SectionId,
          duration: (response.content?.duration_minutes ?? 0) * 60,
        });
        setActiveTab(tabOf(section));
        setCurrentQIndex(0);
        timeExpireCalledRef.current = false;
        justFinishedSectionRef.current = null;

        if (typeof window !== "undefined") {
          sessionStorage.setItem(sectionStorageKey, section.toUpperCase());
        }

        debugLog("Transitioned to section", { section });
      } catch (err) {
        // The next section's content never arrived. Switching tabs anyway would
        // leave the candidate on an empty page with the previous section's
        // content in state, so surface the retry screen instead — it re-runs the
        // whole load against whatever section the backend says is current.
        console.error("Failed to transition to next section:", err);
        setSectionContent(null);
        setError("Дараагийн хэсгийг ачаалж чадсангүй.");
        setCurrentQIndex(0);
        timeExpireCalledRef.current = false;
      }
    },
    [
      params.id,
      sectionOrder,
      sectionStorageKey,
      currentQIndexStorageKey,
      goToSpeaking,
    ],
  );

  // ── Auto-submit answers on change (debounced) ──────────────────────────────
  useEffect(() => {
    if (!sectionContent || !isStarted || isFinished) return;

    const currentSnapshot = JSON.stringify(debouncedWatchAll);
    if (currentSnapshot === prevSubmittedRef.current) return;
    prevSubmittedRef.current = currentSnapshot;

    const attemptId = params.id;

    const submitAnswers = async () => {
      try {
        const formValues = debouncedWatchAll as Record<string, unknown>;

        if (activeTab === "WRITING" && sectionContent.type === "writing") {
          for (const task of sectionContent.tasks) {
            const key = `writing_task_${task.task_number}`;
            const content = formValues[key];
            if (typeof content === "string" && content.trim().length > 0) {
              if (savedWritingRef.current[task.id] === content) continue;
              const wordCount = countWords(content);
              debugLog("writing-submit", {
                task_id: task.id,
                word_count: wordCount,
              });
              await api.post("/api/student/ielts/test/writing/submit", {
                attempt_id: attemptId,
                task_id: task.id,
                content: content,
                word_count: wordCount,
              });
              savedWritingRef.current[task.id] = content;
            }
          }
        } else {
          const endpoint =
            activeTab === "LISTENING"
              ? "/api/student/ielts/test/listening/batch"
              : "/api/student/ielts/test/reading/batch";

          const questionsObj = (formValues.questions ?? {}) as Record<
            string,
            Record<string, unknown>
          >;
          const sectionQuestionIds = new Set(allQuestions.map((q) => q.id));
          const responses: Array<Record<string, unknown>> = [];

          Object.entries(questionsObj).forEach(([qId, val]) => {
            if (!sectionQuestionIds.has(qId)) return;
            const answer =
              typeof val === "object" && val !== null
                ? (val as Record<string, unknown>).answer
                : val;
            if (answer === undefined || answer === null || answer === "")
              return;
            const textAnswer =
              typeof answer === "string" ? answer : String(answer);
            responses.push({
              attempt_id: attemptId,
              question_id: qId,
              text_answer: textAnswer,
            });
          });

          if (responses.length > 0) {
            debugLog("batch-submit", {
              section: activeTab,
              count: responses.length,
            });
            await api.post(endpoint, {
              attempt_id: attemptId,
              responses,
            });
          }
        }
        saveFailCountRef.current = 0;
        setSaveFailing(false);
      } catch (e) {
        console.error("Auto-submit failed:", e);
        saveFailCountRef.current += 1;
        if (saveFailCountRef.current >= 2) setSaveFailing(true);
      }
    };

    submitAnswers();
    if (answersRestored && examId) {
      const flat = formValuesToAnswers(
        debouncedWatchAll as Record<string, unknown>,
      );
      if (Object.keys(flat).length > 0) setAnswersInStore(flat);
    }
  }, [
    debouncedWatchAll,
    activeTab,
    sectionContent,
    isStarted,
    isFinished,
    allQuestions,
    answersRestored,
    examId,
    params.id,
    setAnswersInStore,
  ]);

  // ── Anti-cheat: fullscreen + tab switch warnings ───────────────────────────
  useEffect(() => {
    if (!isStarted || isFinished) return;

    const reportProctorEvent = (eventType: string, message?: string) => {
      if (!examCode || !params.id) return;
      // Fire-and-forget — admin sees this on their next 3s poll. We use
      // sendBeacon when available so it survives if the tab is being closed.
      const body = JSON.stringify({
        code: examCode,
        attempt_id: String(params.id),
        event_type: eventType,
        message,
      });
      const url = "/api/ielts/proctor-event";
      try {
        if (navigator.sendBeacon) {
          const blob = new Blob([body], { type: "application/json" });
          navigator.sendBeacon(url, blob);
          return;
        }
      } catch {
        /* fall through to fetch */
      }
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
      }).catch(() => {});
    };

    // Phones and tablets leave fullscreen and the tab on their own (keyboard,
    // a call, the screen locking). Still report it, but don't scold the candidate.
    const touch = window.matchMedia?.("(pointer: coarse)").matches ?? false;

    const handleFullscreenChange = () => {
      if (!document.fullscreenElement) {
        reportProctorEvent("FULLSCREEN_EXIT");
        if (!touch) toast.warning(
          "Анхааруулга: Бүтэн дэлгэцээс гарах нь шалгалтын дүрэм зөрчилд тооцогдоно!",
          { position: "top-center", autoClose: 5000 },
        );
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        reportProctorEvent("TAB_SWITCH");
        // Flush any pending answers immediately when the tab is backgrounded —
        // protects against losing the last keystrokes if the user switches
        // tabs, locks the screen, or the section is finished externally.
        submitCurrentAnswers().catch(() => {});
        if (!touch) toast.warning("Анхааруулга: Шалгалтын үеэр таб солих хориотой!", {
          position: "top-center",
          autoClose: 10000,
        });
      }
    };

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      // Best-effort flush before navigation. Axios may not finish, but the
      // browser still tries; combined with the periodic safety net below,
      // typed content is very unlikely to be lost.
      submitCurrentAnswers().catch(() => {});
      // Only the candidate leaving on their own is worth stopping. A move the
      // app is making — on to Speaking, out to the results — is not something
      // to ask them to confirm.
      if (leavingDeliberatelyRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    };

    // Periodic safety net: flush every 10s regardless of typing, so even
    // dropped debounce ticks don't leave a long gap of unsaved content.
    const periodicFlush = setInterval(() => {
      submitCurrentAnswers().catch(() => {});
    }, 10_000);

    document.addEventListener("fullscreenchange", handleFullscreenChange);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("beforeunload", handleBeforeUnload);

    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("beforeunload", handleBeforeUnload);
      clearInterval(periodicFlush);
    };
  }, [isStarted, isFinished, submitCurrentAnswers, examCode, params.id]);

  // ── Reset per-section flags when activeTab changes ──────────────────────────
  useEffect(() => {
    timeExpireCalledRef.current = false;
  }, [activeTab]);

  // ── Section timer expiry ───────────────────────────────────────────────────
  const handleTimeExpire = useCallback(async () => {
    if (timeExpireCalledRef.current) return;
    timeExpireCalledRef.current = true;

    // Submit current answers before section ends
    try {
      await submitCurrentAnswers();
    } catch {
      /* best-effort */
    }

    // Notify backend. Awaited: the next section is only loaded once the
    // backend has recorded this one as finished, otherwise the overview still
    // names the section we just closed.
    // After this point the section is over: the flush above was its last, and
    // anything the safety net sent from here on is noise the backend has to
    // reject or redo.
    closedSectionsRef.current.add(currentSectionId);

    justFinishedSectionRef.current = currentSectionId;
    try {
      await fetch("/api/ielts/finish-section", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attempt_id: params.id,
          section: currentSectionId,
        }),
      });
    } catch {
      /* the transition retries/falls back on the test's section order */
    }

    if (isLastSection) {
      toast.success("Шалгалт дууслаа!");
      setIsFinished(true);
    } else {
      // Hold on a fixed break before loading the next section. The next
      // section (and its timer) only starts once the break ends, so the
      // candidate doesn't lose any of their next section's time.
      toast.info(`${SECTION_LABEL[currentSectionId]} дууслаа. Завсарлага.`);
      setFinishedSectionLabel(SECTION_LABEL[currentSectionId]);
      breakStartMsRef.current = Date.now();
      onBreakRef.current = true;
      setOnBreak(true);
    }
  }, [currentSectionId, isLastSection, submitCurrentAnswers, params.id]);

  // ── Listening: the recording ending ends the section ──────────────────
  // There used to be a review window here: the clock was clamped to a
  // backend-supplied two minutes, and only then did the break overlay appear
  // — two minutes of waiting, then two more on the break. The candidate has
  // nothing to transfer (the answers are already typed in), so the audio
  // finishing goes straight down the normal end-of-section path.
  const handleAudioEnded = useCallback(() => {
    if (activeTab !== "LISTENING") return;
    void handleTimeExpire();
  }, [activeTab, handleTimeExpire]);

  const handleDevFinish = useCallback(async () => {
    if (timeExpireCalledRef.current) return;
    timeExpireCalledRef.current = true;

    try { await submitCurrentAnswers(); } catch { /* best-effort */ }

    justFinishedSectionRef.current = currentSectionId;
    try {
      await fetch("/api/ielts/finish-section", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attempt_id: params.id,
          section: currentSectionId,
        }),
      });
    } catch {
      /* the transition retries/falls back on the test's section order */
    }

    if (isLastSection) {
      toast.success("Шалгалт дууслаа!");
      setIsFinished(true);
    } else {
      // Skip break overlay — go straight to next section
      breakStartMsRef.current = null;
      onBreakRef.current = false;
      transitionToNextSection(currentSectionId);
    }
  }, [
    currentSectionId,
    isLastSection,
    submitCurrentAnswers,
    params.id,
    transitionToNextSection,
  ]);

  // These machines are shared: the next candidate sits down at this browser
  // minutes later. As soon as the sitting is over, everything it wrote goes —
  // answers, highlights and notes, the section and audio position, the mock
  // exam session. Only the exam code stays, because the feedback and results
  // screens authenticate with it; it goes when the candidate leaves for home.
  useEffect(() => {
    if (!isFinished) return;
    wipeExamData({ keepExamCode: true });
    if (examId) setAttempt(examId, "COMPLETED");
  }, [isFinished, examId, setAttempt]);

  // ── Render: Loading ─────────────────────────────────────────────────────────
  if (isLoading) {
    return (
      <div className="h-screen flex items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="w-10 h-10 animate-spin text-primary" />
          <p className="text-gray-500 font-medium">Loading exam data...</p>
        </div>
      </div>
    );
  }

  // ── Render: Error ───────────────────────────────────────────────────────────
  if (!isLoading && (error || !sectionContent)) {
    return (
      <div className="h-screen flex items-center justify-center bg-background">
        <div className="max-w-md text-center space-y-6 p-6">
          <h1 className="text-2xl font-semibold text-mint-deep">Алдаа</h1>
          <p className="text-gray-600">{error || "Test not found"}</p>
          <p className="text-sm text-gray-500">
            Хэдхэн секундын дараа дахин оролдоно уу, эсвэл доорх товч дарна уу.
          </p>
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <button
              onClick={() => {
                setError(null);
                setIsLoading(true);
                setRetryKey((k) => k + 1);
              }}
              className="px-5 py-2.5 bg-primary text-white rounded-xl font-semibold hover:bg-primary/90 transition-colors">
              Дахин оролдох
            </button>
            <button
              onClick={() => router.back()}
              className="px-5 py-2.5 bg-paper-3 rounded-xl text-gray-800 font-semibold hover:bg-gray-300 transition-colors">
              Буцах
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── Render: Exam Finished ───────────────────────────────────────────────────
  if (isFinished) {
    return (
      <div className="h-screen flex items-center justify-center bg-gradient-to-br from-primary/5 via-white to-primary/10">
        <div className="max-w-lg w-full bg-white rounded-3xl p-12 text-center space-y-8 shadow-2xl border border-rule">
          <div className="w-20 h-20 bg-green-100 rounded-full flex items-center justify-center mx-auto">
            <CheckCircle2 className="w-10 h-10 text-green-600" />
          </div>
          <div className="space-y-3">
            <h1 className="text-3xl font-semibold text-gray-900 tracking-tight uppercase">
              Шалгалт дууссан
            </h1>
            <p className="text-gray-400 font-semibold uppercase text-[10px] tracking-widest">
              {contentMeta?.test_title ?? ""}
            </p>
            <p className="text-gray-500 font-medium pt-4 border-t">
              Таны шалгалт амжилттай илгээгдлээ.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              if (document.fullscreenElement) {
                document.exitFullscreen().catch(() => {});
              }
              // The sitting was already wiped on finish; the exam code is all
              // that is left and the results screens still need it.
              leavingDeliberatelyRef.current = true;
              router.push(`/ielts/results/${params.id}`);
            }}
            className="w-full py-4 bg-primary text-white rounded-2xl font-semibold text-lg hover:bg-primary/90 transition-all shadow-xl shadow-primary/20 active:scale-95">
            Үр дүн харах
          </button>
          <button
            type="button"
            onClick={() => {
              if (document.fullscreenElement) {
                document.exitFullscreen().catch(() => {});
              }
              leavingDeliberatelyRef.current = true;
              wipeExamData();
              router.push("/ielts");
            }}
            className="w-full py-3 bg-paper-3 text-gray-700 rounded-2xl font-semibold text-base hover:bg-paper-3 transition-all">
            Нүүр хуудас руу буцах
          </button>
        </div>
      </div>
    );
  }

  // ── Render: Main Exam UI ───────────────────────────────────────────────────
  if (!sectionContent) return null;
  return (
    <>
      <OfflineBanner />
      {(tokenClaimFailed || saveFailing) && (
        <div className="fixed top-0 inset-x-0 z-[9999] flex items-center justify-center gap-3 bg-red-600 text-white px-4 py-2.5 text-sm font-semibold shadow-lg">
          <span className="animate-pulse">⚠</span>
          {tokenClaimFailed
            ? "АНХААР: Шалгалтын сесс холбогдсонгүй — хариулт хадгалагдахгүй байна! Хуудсыг дахин ачаална уу."
            : "АНХААР: Хариулт хадгалагдахгүй байна! Интернэт холболт шалгана уу."}
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="ml-4 underline underline-offset-2 hover:no-underline">
            Дахин ачаалах
          </button>
        </div>
      )}
      {cancelledReason !== null && (
        <CancelledModal
          reason={cancelledReason}
          onExit={() => router.push("/ielts")}
        />
      )}
      {onBreak && (
        <BreakOverlay
          seconds={SECTION_BREAK_SECONDS}
          finishedSection={finishedSectionLabel ?? undefined}
          onDone={() => {
            onBreakRef.current = false;
            setOnBreak(false);
            transitionToNextSection(justFinishedSectionRef.current ?? undefined);
          }}
        />
      )}
      {!onBreak && pendingSectionIntro && (
        <SectionIntroCard
          section={pendingSectionIntro.section}
          durationSeconds={pendingSectionIntro.duration}
          onDismiss={() => setPendingSectionIntro(null)}
        />
      )}
      <FormProvider {...methods}>
        <CDIELTSLayout
          title={contentMeta?.test_title ?? ""}
          totalQuestions={totalQuestions}
          userName="IELTS Candidate"
          initialSeconds={timerInitialSeconds}
          onTimeExpire={handleTimeExpire}
          onDevFinish={handleDevFinish}
          onQuestionClick={handleQuestionClick}
          answeredQuestions={answeredSet}
          reviewQuestions={reviewSet}
          activeTab={activeTab}
          onTabChange={(tab) => setActiveTab(tab)}
          hideSectionTabs
          examMode
          layoutMode={layoutMode}
          writingTask={writingTask}
          onWritingTaskChange={(task) => {
            setWritingTask(task);
            if (examId && typeof window !== "undefined") {
              try {
                localStorage.setItem(writingTaskStorageKey, String(task));
              } catch {
                // ignore
              }
            }
          }}
          isWritingTaskAnswered={isWritingTaskAnswered}
          sections={sections}
          onHighlightText={
            activeTab === "READING" || activeTab === "LISTENING"
              ? handleAddHighlight
              : undefined
          }
          onUpdateNote={
            activeTab === "READING" || activeTab === "LISTENING"
              ? handleUpdateNote
              : undefined
          }
          questionsHighlights={activeQuestionsHighlights}
          questionsHighlightVersion={questionsHighlightKey ?? undefined}
          passageHighlights={activePassageHighlights}
          onEraseHighlights={
            activeTab === "READING" || activeTab === "LISTENING"
              ? handleEraseHighlights
              : undefined
          }
          noteEditor={noteEditor}
          onCloseNoteEditor={handleCloseNoteEditor}
          audioUrl={
            activeTab === "LISTENING" && sectionContent.type === "listening"
              ? sectionContent.audio_url
              : null
          }
          audioStorageKey={examId ? `ielts-audio:${examId}` : null}
          onAudioEnded={handleAudioEnded}
          activePartIndex={activePartIndex}
          currentQuestionIndex={currentQIndex}
          onPartChange={(partIndex) => {
            if (sections[partIndex]) {
              setCurrentQIndex(sections[partIndex].start - 1);
            }
          }}
        >
          {/* Left Panel: Content (Reading/Writing) */}
          <div className="space-y-12">
            {activeTab === "READING" && activePassage && (
              <AnimatePresence mode="wait" initial={false}>
                <motion.article
                  key={activePassage.id}
                  initial={{
                    opacity: 0,
                    rotateX: -6,
                    rotateY: 4,
                    rotateZ: 1,
                    scale: 0.99,
                  }}
                  animate={{
                    opacity: 1,
                    rotateX: 0,
                    rotateY: 0,
                    rotateZ: 0,
                    scale: 1,
                  }}
                  exit={{
                    opacity: 0,
                    rotateX: -18,
                    rotateY: 18,
                    rotateZ: -4,
                    scale: 0.95,
                    filter:
                      "drop-shadow(-10px 10px 14px color-mix(in oklch, var(--ink) 18%, transparent))",
                  }}
                  transition={{ duration: 0.55, ease: [0.32, 0.04, 0.18, 1] }}
                  style={{
                    transformOrigin: "100% 100%",
                    transformStyle: "preserve-3d",
                    backfaceVisibility: "hidden",
                  }}
                  className="relative space-y-10 pb-16">
                  {/* Section meta — small, calm, never shouts */}
                  <header className="space-y-5">
                    <div className="flex items-baseline justify-between gap-6 border-b border-rule pb-3">
                      <div className="flex items-baseline gap-4">
                        <span className="font-serif text-[13px] font-medium tracking-tight text-mint-deep">
                          Passage {activePassage.passage_number}
                        </span>
                        <span className="text-[12px] uppercase tracking-[0.18em] text-muted">
                          Reading
                        </span>
                      </div>
                      {/* The button clears both panels, so it must appear when
                          either one has highlights — not just the passage. */}
                      {((highlightsByPassageId[activePassage.id]?.length ?? 0) > 0 ||
                        (highlightsByPassageId[`q-${activePassage.id}`]?.length ??
                          0) > 0) && (
                        <button
                          type="button"
                          onClick={handleClearPassageHighlights}
                          className="text-[12px] font-medium text-muted hover:text-ink-soft transition-colors"
                          title="Remove all highlights on this passage and its questions. Right-click any highlight to remove just that one.">
                          Clear highlights
                        </button>
                      )}
                    </div>
                    <h2 className="font-serif text-3xl sm:text-[2.6rem] font-semibold text-ink leading-[1.08] tracking-[-0.022em]">
                      {activePassage.title}
                    </h2>
                  </header>

                  <ReadingPassage
                    ref={passageRef}
                    content={activePassage.content}
                    highlights={activePassageHighlights}
                    onRemoveHighlight={handleRemoveHighlight}
                    onOpenNote={handleOpenPassageNote}
                  />

                  {/* Page-curl: the brand motif, deployed exactly once per passage */}
                  <span aria-hidden className="page-curl" />
                </motion.article>
              </AnimatePresence>
            )}

            {activeTab === "WRITING" && activeWritingPrompt && (
              <AnimatePresence mode="wait" initial={false}>
                <motion.article
                  key={activeWritingPrompt.id}
                  initial={{
                    opacity: 0,
                    rotateX: -6,
                    rotateY: 4,
                    rotateZ: 1,
                    scale: 0.99,
                  }}
                  animate={{
                    opacity: 1,
                    rotateX: 0,
                    rotateY: 0,
                    rotateZ: 0,
                    scale: 1,
                  }}
                  exit={{
                    opacity: 0,
                    rotateX: -18,
                    rotateY: 18,
                    rotateZ: -4,
                    scale: 0.95,
                    filter:
                      "drop-shadow(-10px 10px 14px color-mix(in oklch, var(--ink) 18%, transparent))",
                  }}
                  transition={{ duration: 0.5, ease: [0.32, 0.04, 0.18, 1] }}
                  style={{
                    transformOrigin: "100% 100%",
                    transformStyle: "preserve-3d",
                    backfaceVisibility: "hidden",
                  }}
                  className="space-y-10 pb-16">
                  <header className="space-y-5">
                    <div className="flex items-baseline gap-4 border-b border-rule pb-3">
                      <span className="font-serif text-[13px] font-medium tracking-tight text-mint-deep">
                        Task {activeWritingPrompt.task_number}
                      </span>
                      <span className="text-[12px] uppercase tracking-[0.18em] text-muted">
                        Writing
                      </span>
                    </div>
                    <h2 className="font-serif text-3xl sm:text-[2.4rem] font-semibold text-ink leading-[1.08] tracking-[-0.022em]">
                      {activeWritingPrompt.title}
                    </h2>
                  </header>

                  <div className="font-serif text-[1.1875rem] leading-[1.7] text-ink max-w-[68ch] whitespace-pre-line">
                    {activeWritingPrompt.prompt}
                  </div>

                  {activeWritingPrompt.visual_content && (
                    <div className="bg-paper-2 p-4 rounded-md border border-rule">
                      <ZoomableImage
                        src={activeWritingPrompt.visual_content}
                        alt={`Visual content for ${activeWritingPrompt.title}`}
                      />
                    </div>
                  )}

                  <p className="text-[11px] uppercase tracking-[0.18em] text-mint-deep">
                    Suggested · {activeWritingPrompt.suggested_time} min
                  </p>
                </motion.article>
              </AnimatePresence>
            )}
          </div>

          {/* Right Panel: Questions / Essay */}
          <div className="space-y-12 pb-24 h-full">
            {activeTab === "WRITING" ? (
              <div className="flex flex-col h-full gap-3">
                <div className="flex items-baseline justify-between border-b border-rule pb-2">
                  <span className="text-[11px] uppercase tracking-[0.18em] text-muted">
                    Your essay
                  </span>
                  <span className="text-[12px] font-medium text-ink-soft tabular-nums">
                    {getWordCount(
                      (() => {
                        const v = watchAll[`writing_task_${writingTask}`];
                        return typeof v === "string" ? v : "";
                      })(),
                    )}{" "}
                    words
                  </span>
                </div>
                <textarea
                  key={`writing_task_${writingTask}`}
                  {...methods.register(`writing_task_${writingTask}`, {
                    // Flush on blur so clicking outside the textarea immediately
                    // posts the latest content (no debounce wait).
                    onBlur: () => {
                      submitCurrentAnswers().catch(() => {});
                    },
                  })}
                  // Exam integrity: the candidate must write unaided. Disable all
                  // browser writing assistance — spellcheck squiggles, autocorrect,
                  // autocapitalize, autocomplete — and block the right-click menu
                  // (which exposes spellcheck suggestions, synonyms, and translate).
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  autoComplete="off"
                  data-gramm="false"
                  data-gramm_editor="false"
                  data-enable-grammarly="false"
                  onContextMenu={(e) => e.preventDefault()}
                  className="flex-1 w-full min-h-[45dvh] sm:min-h-[640px] p-4 sm:p-8 font-serif text-[1.1875rem] leading-[1.75] tracking-tight text-ink bg-paper border border-rule rounded-md focus:border-mint focus:ring-1 focus:ring-mint/30 outline-none resize-none transition-all"
                  placeholder="Begin writing here…"
                />
              </div>
            ) : (
              <>
                {/* Section / passage level instructions.
                    Skip these when a question group already renders the same
                    text in its own header — otherwise the instruction (and the
                    "Questions N–M" label box) shows up twice. */}
                {activeTab === "LISTENING" && (() => {
                  const sec = listeningSections[listeningPartIndex];
                  if (!sec?.instructions) return null;
                  if (isInstructionShownInGroups(sec.instructions)) return null;
                  return (
                    <p className="text-base font-bold text-ink border-b border-rule pb-4 mb-2">
                      {sec.instructions}
                    </p>
                  );
                })()}
                {activeTab === "READING" &&
                  sectionContent?.type === "reading" &&
                  sectionContent.instructions &&
                  !isInstructionShownInGroups(sectionContent.instructions) && (
                    <p className="text-base font-bold text-ink border-b border-rule pb-4 mb-2">
                      {sectionContent.instructions}
                    </p>
                  )}
                {/* Dynamic group-based rendering */}
                <div className="space-y-20">
                  {groupsToShow.map((group, idx) => (
                    <GroupDispatcher
                      key={group.id ?? idx}
                      group={group}
                      reviewSet={reviewSet}
                      toggleReview={toggleReview}
                      flashQuestionNumber={flashQuestionNumber}
                      disabled={isFinished}
                    />
                  ))}
                </div>
              </>
            )}
          </div>
        </CDIELTSLayout>
      </FormProvider>
    </>
  );
}
