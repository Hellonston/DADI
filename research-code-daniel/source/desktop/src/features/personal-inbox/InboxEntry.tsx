import { PersonalInbox as PreviewInbox } from "./PersonalInbox";
import type { IntegrationIssue } from "../connections/types";
import { WorkerInbox } from "./WorkerInbox";

export type InboxProps = {
  onFixIntegration?: (issue: IntegrationIssue) => void | Promise<void>;
  active?: boolean;
  projectPath?: string;
  onCreateSkill?: (
    projectPath: string,
    prompt: string,
    creationId: string,
  ) => Promise<void>;
  requestedView?: { view: "integrations" | "messages"; requestId: number; connectionId?: string; workerId?: string };
};

export function InboxEntry({
  onFixIntegration,
  requestedView,
  projectPath,
  onCreateSkill,
  active,
}: InboxProps) {
  return import.meta.env.VITE_HARNESS_UI_TEST === "1" &&
    !new URLSearchParams(window.location.search).has("worker-inbox") ? (
    <PreviewInbox
      onFixIntegration={onFixIntegration}
      requestedView={requestedView}
    />
  ) : (
    <WorkerInbox
      active={active}
      projectPath={projectPath}
      onCreateSkill={onCreateSkill}
      onFixIntegration={onFixIntegration}
      requestedView={requestedView}
    />
  );
}
