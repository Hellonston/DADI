import { AgentMarkdown } from "../sessions/ui/AgentMarkdown";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Plus,
  Pencil,
  Globe,
  ArrowLeft,
  MessageSquare,
  Sparkles,
  FileScript,
} from "../../shared/ui/icons";
import { useOnlineStatus } from "../../shared/hooks/useOnlineStatus";
import { IllustratedEmptyState } from "../../shared/ui/IllustratedEmptyState";
import { PanelSkeleton } from "../../shared/ui/PanelSkeleton";
import { Integrations } from "../connections/Integrations";
import { integrationFixPrompt } from "../connections/fixHandoff";
import type { IntegrationIssue } from "../connections/types";
import type { InboxProps } from "./InboxEntry";
import {
  scopedWorkerHost,
  type Worker,
  type WorkerConfig,
} from "../../platform/tauri/workerHost";
import { BotAvatar } from "./BotAvatar";
import { WorkerBrowser } from "./WorkerBrowser";
import { SelectedHostBar } from "./SelectedHostBar";
import { useHostCatalog } from "../devices/hostCatalog";
import { useInboxResources } from "./useInboxResources";
import { WorkerAutomations } from "./WorkerAutomations";
import { WorkerRunStatus } from "./WorkerRunStatus";
import { WorkerProfileEditor } from "./WorkerProfileEditor";
import { SkillsCatalog } from "./SkillsCatalog";
import { useWorkerConversation } from "./useWorkerConversation";
import { InboxVisibility } from "./InboxDialog";
import {
  appearance,
  errorText,
  requestId,
  type CatalogLoadState,
} from "./workerUi";
import { ActionNotice } from "../../shared/ui/ActionNotice";
import { ProfileSaveError, saveWorkerProfile } from "./saveWorkerProfile";
import "./inbox.css";
import "./editors.css";

export function WorkerInbox(props: InboxProps) {
  const host = useHostCatalog(props.active ?? true);
  if (!host.data)
    return (
      <div className="personal-inbox" data-testid="personal-inbox">
        <div className="pi-message-state">
          {host.isError ? (
            <IllustratedEmptyState
              icon={Globe}
              title="Could not load Inbox"
              description="Check your computer connection and try again."
            >
              <button
                className="pi-primary"
                onClick={() => void host.refetch({ cancelRefetch: false })}
              >
                Retry
              </button>
            </IllustratedEmptyState>
          ) : (
            <PanelSkeleton label="Loading Inbox" layout="conversation" />
          )}
        </div>
      </div>
    );
  return (
    <ScopedWorkerInbox
      key={host.data.selectedHostId ?? "local"}
      {...props}
      hostId={host.data.selectedHostId}
    />
  );
}

function ScopedWorkerInbox({
  onFixIntegration,
  requestedView,
  projectPath,
  onCreateSkill,
  active,
  hostId,
}: InboxProps & { hostId: string | null }) {
  const workerHost = useMemo(() => scopedWorkerHost(hostId), [hostId]);
  const [selected, setSelected] = useState<string | null>(null);
  const online = useOnlineStatus();
  const pendingSends = useRef(new Map<string, string>());
  const pendingFixes = useRef(new Map<string, string>());
  const profileMutation = useRef<{ key: string; id: string } | null>(null);
  const [browser, setBrowser] = useState(false);
  const [showList, setShowList] = useState(true);
  const [view, setView] = useState<
    "messages" | "automations" | "integrations" | "skills"
  >("messages");
  const {
    detail,
    state: detailState,
    retry: retryDetail,
    acceptView,
  } = useWorkerConversation(
    selected,
    (active ?? true) && view === "messages" && !browser,
    hostId,
  );
  useEffect(() => {
    if (requestedView) { setView(requestedView.view); if (requestedView.workerId) setSelected(requestedView.workerId); }
  }, [requestedView?.requestId]);
  const [editor, setEditor] = useState<Worker | "new" | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [partialNotice, setPartialNotice] = useState("");
  const [pendingSkills, setPendingSkills] = useState<string[]>([]);
  const {
    directory,
    catalog,
    connectors,
    catalogPending,
    catalogFailed,
    refreshDirectory: refresh,
    refreshCatalog,
    acceptDirectory,
    acceptWorker,
  } = useInboxResources(
    hostId,
    view === "skills" || view === "integrations" || editor !== null,
  );
  const workers = directory.data?.workers ?? [];
  const assignments = directory.data?.assignments ?? {
    accounts: [],
    workspaces: {},
  };
  const skills = catalog.data?.skills ?? [];
  const integrations = catalog.data?.integrations ?? [];
  const workerState = directory.isError
    ? "failed"
    : directory.data
      ? "ready"
      : "loading";
  const catalogState: CatalogLoadState = catalogFailed
    ? { status: "failed", message: "Could not load the catalog." }
    : catalogPending
      ? { status: "loading" }
      : { status: "ready" };
  useEffect(() => {
    if (!directory.data) return;
    setSelected((current) =>
      current && workers.some((worker) => worker.id === current)
        ? current
        : (workers[0]?.id ?? null),
    );
  }, [directory.data]);
  useEffect(() => {
    if (!catalog.data) return;
    setPendingSkills((current) =>
      current.filter(
        (id) =>
          !catalog.data.skills.some((skill) => skill.importRequestId === id),
      ),
    );
  }, [catalog.data]);
  useEffect(() => {
    if (!(active ?? true) || !pendingSkills.length) return;
    let inFlight = false;
    const read = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        await refreshCatalog();
      } catch {
        /* The catalog retains its last confirmed data. */
      } finally {
        inFlight = false;
      }
    };
    void read();
    const timer = window.setInterval(() => void read(), 2000);
    return () => window.clearInterval(timer);
  }, [active, pendingSkills.length, refreshCatalog]);
  const skillWorkerId = editor && editor !== "new" ? editor.id : selected;
  const skillProjectPath =
    hostId === null
      ? projectPath
      : skillWorkerId
        ? assignments.workspaces[skillWorkerId]
        : undefined;
  const createSkill = (
    hostId === null ? !!onCreateSkill : !!skillWorkerId && !!skillProjectPath
  )
    ? async (path: string, name: string, creationId: string) => {
        const task = await workerHost.capability("skillCreationTask", {
          projectPath: path,
          name,
          requestId: creationId,
        });
        setPendingSkills((current) =>
          current.includes(creationId) ? current : [...current, creationId],
        );
        if (hostId === null) {
          await onCreateSkill!(path, task.prompt, creationId);
        } else {
          await workerHost.request("submit", {
            workerId: skillWorkerId!,
            content: task.prompt,
            requestId: creationId,
          });
          if (!editor) setView("messages");
        }
      }
    : undefined;
  const fixIntegration =
    hostId === null
      ? onFixIntegration
      : selected
        ? async (issue: IntegrationIssue) => {
            const content = integrationFixPrompt(issue);
            const key = JSON.stringify([selected, content]);
            const id = pendingFixes.current.get(key) ?? requestId();
            pendingFixes.current.set(key, id);
            await workerHost.request("submit", {
              workerId: selected,
              content,
              requestId: id,
            });
            pendingFixes.current.delete(key);
            setView("messages");
          }
        : undefined;
  const save = async (
    config: WorkerConfig,
    credentials: Record<string, { accountId: string; secret: string }>,
    catalogWrite: boolean,
  ) => {
    try {
      const initialWorkerId =
        editor && editor !== "new" ? editor.id : undefined;
      const key = JSON.stringify({ initialWorkerId, config });
      if (profileMutation.current?.key !== key)
        profileMutation.current = { key, id: requestId() };
      const savedView = await saveWorkerProfile({
        client: workerHost,
        initialWorkerId,
        mutationId: profileMutation.current.id,
        config,
        credentials,
        catalogWrite,
        skills,
        integrations,
        onCreated: (value) => {
          if (editor === "new") setEditor(value);
        },
      });
      const worker = savedView.worker;
      acceptView(savedView);
      await acceptWorker(worker);
      setSelected(worker.id);
      setPartialNotice("");
      try {
        await refresh();
      } catch {
        const message =
          "Profile saved. The list could not refresh. Retry the refresh.";
        setPartialNotice(message);
      }
      profileMutation.current = null;
      setError("");
      setEditor(null);
    } catch (reason) {
      if (reason instanceof ProfileSaveError) {
        const {
          workers: currentWorkers,
          assignments: currentAssignments,
          view: currentView,
          message,
        } = reason.readback;
        await acceptDirectory({
          ...(currentWorkers ? { workers: currentWorkers } : {}),
          ...(currentAssignments ? { assignments: currentAssignments } : {}),
        });
        if (currentView) {
          await acceptWorker(currentView.worker);
          acceptView(currentView);
          setSelected(currentView.worker.id);
        }
        setPartialNotice(message);
      }
      throw reason;
    }
  };
  const send = async () => {
    if (!selected || !drafts[selected]?.trim()) return;
    const submittedDraft = drafts[selected];
    const content = submittedDraft.trim();
    const key = JSON.stringify([selected, content]);
    const id = pendingSends.current.get(key) ?? requestId();
    pendingSends.current.set(key, id);
    const submission = { workerId: selected, content, requestId: id };
    try {
      await workerHost.request("submit", submission);
      pendingSends.current.delete(key);
      setDrafts((current) =>
        current[selected] === submittedDraft
          ? { ...current, [selected]: "" }
          : current,
      );
      acceptView(await workerHost.request("view", { workerId: selected }));
      setError("");
    } catch (reason) {
      setError(errorText(reason));
    }
  };
  return (
    <InboxVisibility.Provider value={active ?? true}>
      <div
        className={`personal-inbox ${showList ? "pi-show-list" : "pi-show-chat"}`}
        data-testid="personal-inbox"
      >
        <header className="pi-toolbar">
          <nav className="pi-tabs" aria-label="Inbox views">
            {(
              ["messages", "automations", "integrations", "skills"] as const
            ).map((item) => (
              <button
                key={item}
                aria-current={view === item ? "page" : undefined}
                onClick={() => setView(item)}
              >
                {item[0].toUpperCase() + item.slice(1)}
              </button>
            ))}
          </nav>
        </header>
        {!online && (
          <div className="pi-offline-hint" role="status">
            <Globe size={16} aria-hidden="true" />
            <span>
              {assignments.remoteHostId
                ? "Internet offline · remote work may be unavailable"
                : "Internet offline · local work is available"}
            </span>
          </div>
        )}
        {error && (
          <ActionNotice
            message="The request could not be confirmed. Check the current state before retrying."
            action="Refresh"
            onAction={() => {
              void Promise.all([refresh(), refreshCatalog()])
                .then(() => setError(""))
                .catch((reason) => setError(errorText(reason)));
            }}
          />
        )}
        {partialNotice && !editor && (
          <ActionNotice
            message={partialNotice}
            action="Refresh"
            onAction={() => {
              void refresh()
                .then(() => setPartialNotice(""))
                .catch((reason) => setError(errorText(reason)));
            }}
          />
        )}
        {view === "messages" && (
          <div className="pi-message-layout">
            {!workers.length ? (
              <section className="pi-message-state" aria-label="Messages">
                {workerState === "loading" ? (
                  <PanelSkeleton
                    label="Loading messages"
                    layout="conversation"
                  />
                ) : workerState === "failed" ? (
                  <IllustratedEmptyState
                    icon={MessageSquare}
                    supportingIcons={[Globe, Sparkles]}
                    title="Could not load messages"
                    description="Reconnect to your local worker service."
                  >
                    <button
                      className="pi-primary"
                      onClick={() => void refresh().catch(() => {})}
                    >
                      Retry
                    </button>
                  </IllustratedEmptyState>
                ) : (
                  <IllustratedEmptyState
                    icon={MessageSquare}
                    supportingIcons={[Sparkles, FileScript]}
                    title="Meet your next agent"
                    description="Create an agent and give it something to do."
                  >
                    <button
                      className="pi-primary"
                      onClick={() => setEditor("new")}
                    >
                      <Plus size={16} aria-hidden="true" />
                      Create agent
                    </button>
                  </IllustratedEmptyState>
                )}
              </section>
            ) : (
              <>
                <aside className="pi-conversations" aria-label="Conversations">
                  <header>
                    <h2>Messages</h2>
                    <button
                      className="pi-icon"
                      aria-label="New agent"
                      onClick={() => setEditor("new")}
                    >
                      <Plus size={18} />
                    </button>
                  </header>
                  {workerState === "failed" && !partialNotice && !error && (
                    <ActionNotice
                      message="The agent list could not refresh."
                      action="Retry"
                      onAction={() => void refresh().catch(() => {})}
                    />
                  )}
                  <div className="pi-conversation-list">
                    {workers.map((worker) => (
                      <button
                        className={`pi-conversation-row ${selected === worker.id ? "pi-selected" : ""}`}
                        key={worker.id}
                        onClick={() => {
                          setBrowser(false);
                          setSelected(worker.id);
                          setShowList(false);
                        }}
                      >
                        <BotAvatar
                          name={worker.name}
                          appearance={worker.appearance ?? appearance}
                          size={36}
                        />
                        <strong>{worker.name}</strong>
                      </button>
                    ))}
                  </div>
                </aside>
                {browser && selected ? (
                  <WorkerBrowser
                    client={workerHost}
                    workerId={selected}
                    onClose={() => setBrowser(false)}
                  />
                ) : detail && detail.worker.id === selected ? (
                  <section
                    className="pi-conversation"
                    aria-label={`Conversation with ${detail.worker.name}`}
                  >
                    <SelectedHostBar active={active ?? true} />
                    <header className="pi-conversation-head">
                      <button
                        className="pi-icon pi-back"
                        aria-label="Back to messages"
                        onClick={() => setShowList(true)}
                      >
                        <ArrowLeft size={18} />
                      </button>
                      <BotAvatar
                        name={detail.worker.name}
                        appearance={detail.worker.appearance ?? appearance}
                        size={36}
                      />
                      <div className="pi-heading">
                        <h2>{detail.worker.name}</h2>
                      </div>
                      <button
                        className="pi-icon"
                        aria-label="Edit agent profile"
                        onClick={() => setEditor(detail.worker)}
                      >
                        <Pencil size={18} />
                      </button>
                      <button
                        className="pi-icon"
                        aria-label="Open worker browser"
                        onClick={() => setBrowser(true)}
                      >
                        <Globe size={18} />
                      </button>
                    </header>
                    <div className="pi-conversation-body">
                      <div className="pi-chat-column">
                        {detailState === "failed" && (
                          <ActionNotice
                            message="Messages could not refresh. Your draft is safe."
                            action="Retry"
                            onAction={() => retryDetail()}
                          />
                        )}
                        <div
                          className="pi-transcript"
                          role="log"
                          aria-label="Messages"
                        >
                          {detail.messages.map((message) => (
                            <article key={message.id}>
                              <strong>
                                {message.role === "user"
                                  ? "You"
                                  : detail.worker.name}
                              </strong>
                              {message.role === "assistant" ? <AgentMarkdown text={message.content} /> : <p>{message.content}</p>}
                            </article>
                          ))}
                          {detail.attempts
                            ?.filter(
                              (attempt) =>
                                attempt.state === "running" &&
                                detail.runs.some(
                                  (run) =>
                                    run.id === attempt.runId &&
                                    run.state === "running",
                                ),
                            )
                            .map((attempt) => {
                              const text = (detail.events ?? [])
                                .filter(
                                  (event) =>
                                    event.type === "provider.text" &&
                                    event.runId === attempt.runId &&
                                    event.attemptId === attempt.id,
                                )
                                .sort((a, b) => a.sequence - b.sequence)
                                .map((event) => event.text ?? "")
                                .join("");
                              return text ? (
                                <article
                                  key={attempt.id}
                                  aria-label="Response in progress"
                                >
                                  <strong>{detail.worker.name}</strong>
                                  <AgentMarkdown text={text} streaming />
                                </article>
                              ) : null;
                            })}
                          <WorkerRunStatus
                            detail={detail}
                            onPause={(paused) => {
                              void workerHost
                                .request("pause", {
                                  workerId: detail.worker.id,
                                  paused,
                                })
                                .then(() =>
                                  workerHost.request("view", {
                                    workerId: detail.worker.id,
                                  }),
                                )
                                .then(acceptView)
                                .catch((reason) => setError(errorText(reason)));
                            }}
                            onStop={(runId) => {
                              void workerHost
                                .request("cancel", {
                                  workerId: detail.worker.id,
                                  runId,
                                })
                                .then(() =>
                                  workerHost.request("view", {
                                    workerId: detail.worker.id,
                                  }),
                                )
                                .then(acceptView)
                                .catch((reason) => setError(errorText(reason)));
                            }}
                          />
                        </div>
                        <form
                          className="pi-composer"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void send();
                          }}
                        >
                          <textarea
                            aria-label="Message"
                            value={drafts[selected!] ?? ""}
                            onChange={(event) =>
                              setDrafts({
                                ...drafts,
                                [selected!]: event.target.value,
                              })
                            }
                          />
                          <button
                            className="pi-send"
                            disabled={!drafts[selected!]?.trim()}
                            type="submit"
                          >
                            Send
                          </button>
                        </form>
                      </div>
                    </div>
                  </section>
                ) : (
                  <section
                    className="pi-conversation pi-message-state"
                    aria-label="Conversation"
                  >
                    <button
                      className="pi-icon pi-back"
                      aria-label="Back to messages"
                      onClick={() => setShowList(true)}
                    >
                      <ArrowLeft size={18} />
                    </button>
                    {detailState === "failed" ? (
                      <IllustratedEmptyState
                        icon={MessageSquare}
                        supportingIcons={[Globe, Sparkles]}
                        title="Could not load this conversation"
                        description="Your saved messages are still on this computer."
                      >
                        <button
                          className="pi-primary"
                          onClick={() => retryDetail()}
                        >
                          Retry
                        </button>
                      </IllustratedEmptyState>
                    ) : (
                      <PanelSkeleton
                        label="Loading conversation"
                        layout="conversation"
                      />
                    )}
                  </section>
                )}
              </>
            )}
          </div>
        )}
        {view === "automations" &&
          (!workers.length && workerState !== "ready" ? (
            <section className="pi-automations" aria-label="Automations">
              {workerState === "loading" ? (
                <PanelSkeleton label="Loading automations" />
              ) : (
                <IllustratedEmptyState
                  icon={MessageSquare}
                  title="Could not load agents"
                  description="Try again to load your local agents and schedules."
                >
                  <button
                    className="pi-primary"
                    onClick={() => void refresh().catch(() => {})}
                  >
                    Retry
                  </button>
                </IllustratedEmptyState>
              )}
            </section>
          ) : (
            <WorkerAutomations
              workers={workers}
              hostId={hostId}
              assignments={assignments}
              onCreateWorker={() => setEditor("new")}
            />
          ))}
        {view === "integrations" && (
          <Integrations
            selectedConnectionId={requestedView?.connectionId}
            onFixIntegration={fixIntegration}
            catalog={integrations}
            hostId={hostId}
            catalogState={catalogState}
            onRefresh={refreshCatalog}
          />
        )}
        {view === "skills" && (
          <SkillsCatalog
            client={workerHost}
            skills={skills}
            refresh={refreshCatalog}
            projectPath={skillProjectPath}
            allowFileImport={hostId === null}
            onCreate={createSkill}
            loadState={catalogState}
          />
        )}
        {editor && (
          <WorkerProfileEditor
            client={workerHost}
            projectPath={skillProjectPath}
            allowFileImport={hostId === null}
            onCreateSkill={createSkill}
            onImportedSkill={refreshCatalog}
            worker={editor === "new" ? undefined : editor}
            assignments={assignments}
            skills={skills}
            integrations={integrations}
            connectors={connectors}
            catalogState={catalogState}
            onRetryCatalog={() => {
              void refreshCatalog().catch(() => {});
            }}
            onClose={() => setEditor(null)}
            onSave={save}
          />
        )}
      </div>
    </InboxVisibility.Provider>
  );
}
