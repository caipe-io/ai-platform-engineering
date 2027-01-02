"use client";

import { useToast } from "@/components/ui/toast";
import {
parseSkillMd,
resolvePersistedSkillMarkdownForEditor,
updateAllowedToolsInFrontmatter,
} from "@/lib/skill-md-parser";
import { useAgentSkillsStore } from "@/store/agent-skills-store";
import {
type AgentSkill,
type CreateAgentSkillInput,
type SkillInputVariable,
type SkillVisibility,
type WorkflowDifficulty,
} from "@/types/agent-skill";
import { useCallback,useEffect,useMemo,useRef,useState } from "react";

/**
 * `useSkillForm` — single source of truth for the Skill authoring form.
 *
 * Owns every piece of state that the legacy `SkillsBuilderEditor` previously
 * held inline plus the submit/dirty plumbing, so the (much smaller) new
 * Workspace components and the existing Builder can both consume the same
 * hook without duplicating logic.
 *
 * Behavior is intentionally identical to the inline state in
 * `SkillsBuilderEditor` as of the extraction; see the corresponding tests in
 * `__tests__/use-skill-form.test.ts`.
 */
export interface UseSkillFormOptions {
  existingConfig?: AgentSkill;
  /**
   * Called after a successful create/update.
   *
   * `result.id` is the persisted skill id — for the create path this is the
   * newly-minted server-side id (the in-memory `existingConfig` is still
   * `undefined` at that point), for updates it echoes `existingConfig.id`.
   * `result.created` is `true` when the call hit the create branch and
   * `false` for updates, so callers can distinguish post-create flows
   * (e.g. navigate to the persisted workspace + kick off a scan) from
   * in-place save flows.
   */
  onSuccess?: (result: { id: string; created: boolean }) => void;
  /** Used by the parent shell when the form requests a discard-aware close. */
  onClose?: () => void;
}

export interface UseSkillFormResult {
  // ---- Identity -----------------------------------------------------------
  isEditMode: boolean;

  // ---- Metadata form ------------------------------------------------------
  formData: {
    name: string;
    description: string;
    category: string;
    difficulty: WorkflowDifficulty;
    thumbnail: string;
  };
  setFormData: React.Dispatch<
    React.SetStateAction<UseSkillFormResult["formData"]>
  >;
  tags: string[];
  setTags: React.Dispatch<React.SetStateAction<string[]>>;
  visibility: SkillVisibility;
  setVisibility: React.Dispatch<React.SetStateAction<SkillVisibility>>;
  selectedTeamIds: string[];
  setSelectedTeamIds: React.Dispatch<React.SetStateAction<string[]>>;

  // ---- Variables ----------------------------------------------------------
  inputVariables: SkillInputVariable[];
  setInputVariables: React.Dispatch<React.SetStateAction<SkillInputVariable[]>>;

  // ---- Tools --------------------------------------------------------------
  allowedTools: string[];
  setAllowedTools: React.Dispatch<React.SetStateAction<string[]>>;

  // ---- SKILL.md content ---------------------------------------------------
  skillContent: string;
  setSkillContent: React.Dispatch<React.SetStateAction<string>>;
  /**
   * Use when content originates from a non-typing source (template load, AI,
   * import, undo/redo) — re-parses frontmatter and resyncs `allowedTools`
   * without re-triggering the tools→frontmatter effect.
   */
  setSkillContentAndSyncTools: (next: string) => void;

  // ---- Ancillary files ----------------------------------------------------
  ancillaryFiles: Record<string, string>;
  setAncillaryFiles: React.Dispatch<
    React.SetStateAction<Record<string, string>>
  >;
  ancillaryTotalBytes: number;
  ancillaryOverLimit: boolean;

  // ---- Validation / submission --------------------------------------------
  errors: Record<string, string>;
  setErrors: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  isSubmitting: boolean;
  submitStatus: "idle" | "success" | "error";
  validateForm: () => boolean;
  handleSubmit: (extras?: Partial<CreateAgentSkillInput>) => Promise<void>;
  cancelPendingNavigation: () => void;

  // ---- Dirty / discard plumbing ------------------------------------------
  isDirty: boolean;
  saved: boolean;
  showDiscardConfirm: boolean;
  guardedClose: () => void;
  confirmDiscard: () => void;
  cancelDiscard: () => void;

  /** Force re-seed all state from a (possibly different) `existingConfig`. */
  resetForConfig: (next?: AgentSkill) => void;

  // ---- Internal sync ref (exposed only for the tools↔frontmatter effect) -
  toolSyncRef: React.MutableRefObject<boolean>;
}

const DEFAULT_FORM = {
  name: "",
  description: "",
  category: "Custom",
  difficulty: "beginner" as WorkflowDifficulty,
  thumbnail: "Zap",
};

function initialAllowedTools(existing?: AgentSkill): string[] {
  const md = resolvePersistedSkillMarkdownForEditor(existing);
  const parsed = parseSkillMd(md);
  if (parsed.allowedTools.length > 0) return parsed.allowedTools;
  return existing?.metadata?.allowed_tools || [];
}

export function useSkillForm({
  existingConfig,
  onSuccess,
  onClose,
}: UseSkillFormOptions = {}): UseSkillFormResult {
  // Keep the server-assigned ID after creation so later saves update the same Skill.
  const createdSkillIdRef = useRef<string | undefined>(undefined);
  // Prevent the creation callback from firing more than once.
  const creationCompletionDeliveredRef = useRef(false);
  const [pendingCreationId, setPendingCreationId] = useState<string>();
  const [pendingUpdateId, setPendingUpdateId] = useState<string>();
  const cancelPendingNavigation = useCallback(() => {
    setPendingCreationId(undefined);
    setPendingUpdateId(undefined);
  }, []);
  const onSuccessRef = useRef(onSuccess);

  useEffect(() => {
    onSuccessRef.current = onSuccess;
  }, [onSuccess]);
  const isEditMode = !!existingConfig || !!createdSkillIdRef.current;
  const { createSkill, updateSkill } = useAgentSkillsStore();
  const { toast } = useToast();

  // ---- Form data --------------------------------------------------------
  const [formData, setFormData] = useState<UseSkillFormResult["formData"]>({
    name: existingConfig?.name || DEFAULT_FORM.name,
    description: existingConfig?.description || DEFAULT_FORM.description,
    category: existingConfig?.category || DEFAULT_FORM.category,
    difficulty:
      (existingConfig?.difficulty as WorkflowDifficulty) || DEFAULT_FORM.difficulty,
    thumbnail: existingConfig?.thumbnail || DEFAULT_FORM.thumbnail,
  });
  const [tags, setTags] = useState<string[]>(
    existingConfig?.metadata?.tags || [],
  );
  const [visibility, setVisibility] = useState<SkillVisibility>(
    existingConfig?.visibility || "private",
  );
  const [selectedTeamIds, setSelectedTeamIds] = useState<string[]>(
    existingConfig?.shared_with_teams || [],
  );
  const [inputVariables, setInputVariables] = useState<SkillInputVariable[]>(
    existingConfig?.metadata?.input_variables || [],
  );
  const [skillContent, setSkillContent] = useState<string>(() =>
    resolvePersistedSkillMarkdownForEditor(existingConfig),
  );
  const [ancillaryFiles, setAncillaryFiles] = useState<
    Record<string, string>
  >(existingConfig?.ancillary_files || {});
  const [allowedTools, setAllowedTools] = useState<string[]>(() =>
    initialAllowedTools(existingConfig),
  );

  const ancillaryTotalBytes = useMemo(
    () =>
      Object.values(ancillaryFiles).reduce(
        (sum, v) => sum + new Blob([v]).size,
        0,
      ),
    [ancillaryFiles],
  );
  const ancillaryOverLimit = ancillaryTotalBytes > 5 * 1024 * 1024;

  // Tools sync ref — flipped on by `setSkillContentAndSyncTools` to suppress
  // the next tools→frontmatter effect run (otherwise we'd write the same
  // tools we just parsed back into frontmatter, churning the editor).
  const toolSyncRef = useRef(false);

  const setSkillContentAndSyncTools = useCallback((next: string) => {
    setSkillContent(next);
    const parsed = parseSkillMd(next);
    toolSyncRef.current = true;
    setAllowedTools(parsed.allowedTools);
  }, []);

  // ---- Dirty tracking ---------------------------------------------------
  const formResetVersionRef = useRef(0);

  useEffect(() => {
    return () => {
      formResetVersionRef.current += 1;
    };
  }, []);

  const initialSnapshotRef = useRef({
    name: existingConfig?.name || DEFAULT_FORM.name,
    description: existingConfig?.description || DEFAULT_FORM.description,
    category: existingConfig?.category || DEFAULT_FORM.category,
    difficulty:
      (existingConfig?.difficulty as WorkflowDifficulty) ||
      DEFAULT_FORM.difficulty,
    thumbnail: existingConfig?.thumbnail || DEFAULT_FORM.thumbnail,
    tags: existingConfig?.metadata?.tags || [],
    skillContent: resolvePersistedSkillMarkdownForEditor(existingConfig),
    visibility: existingConfig?.visibility || "private",
    selectedTeamIds: existingConfig?.shared_with_teams || [],
    allowedTools: initialAllowedTools(existingConfig),
    inputVariables: existingConfig?.metadata?.input_variables || [],
    ancillaryFiles: existingConfig?.ancillary_files || {},
  });

  const [saved, setSaved] = useState(false);
  const isDirty = (() => {
    const s = initialSnapshotRef.current;
    return (
      formData.name.trim() !== s.name.trim() ||
      formData.description.trim() !== s.description.trim() ||
      formData.category !== s.category ||
      formData.difficulty !== s.difficulty ||
      formData.thumbnail !== s.thumbnail ||
      skillContent !== s.skillContent ||
      visibility !== s.visibility ||
      JSON.stringify(tags) !== JSON.stringify(s.tags) ||
      JSON.stringify(selectedTeamIds) !== JSON.stringify(s.selectedTeamIds) ||
      JSON.stringify(allowedTools) !== JSON.stringify(s.allowedTools) ||
      JSON.stringify(inputVariables) !== JSON.stringify(s.inputVariables) ||
      Object.keys(ancillaryFiles).length !==
        Object.keys(s.ancillaryFiles).length ||
      Object.keys(ancillaryFiles).some(
        (fileName) => ancillaryFiles[fileName] !== s.ancillaryFiles[fileName],
      )
    );
  })();

  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);

  const guardedClose = useCallback(() => {
    if (isDirty) {
      setShowDiscardConfirm(true);
      return;
    }
    onClose?.();
  }, [isDirty, onClose]);

  const confirmDiscard = useCallback(() => {
    setShowDiscardConfirm(false);
    onClose?.();
  }, [onClose]);

  const cancelDiscard = useCallback(() => {
    setShowDiscardConfirm(false);
  }, []);

  // ---- Validation -------------------------------------------------------
  const [errors, setErrors] = useState<Record<string, string>>({});

  const validateForm = useCallback((): boolean => {
    const newErrors: Record<string, string> = {};
    if (!formData.name.trim()) newErrors.name = "Skill name is required";
    if (!formData.category) newErrors.category = "Category is required";
    if (!skillContent.trim())
      newErrors.skillContent = "Skill content is required";
    if (visibility === "team" && selectedTeamIds.length === 0) {
      newErrors.teams = "Select at least one team to share with";
    }
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  }, [
    formData.name,
    formData.category,
    skillContent,
    visibility,
    selectedTeamIds,
  ]);

  // ---- Submit -----------------------------------------------------------
  const submittingRef = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitStatus, setSubmitStatus] = useState<
    "idle" | "success" | "error"
  >("idle");

  const handleSubmit = useCallback(
    async (extras?: Partial<CreateAgentSkillInput>): Promise<void> => {
      if (submittingRef.current) return;
      if (!validateForm()) return;

      submittingRef.current = true;
      const submitResetVersion = formResetVersionRef.current;

      // A new Save must not complete an earlier pending navigation.
      setPendingCreationId(undefined);
      setPendingUpdateId(undefined);

      setIsSubmitting(true);
      setSubmitStatus("idle");

      try {
        const parsed = parseSkillMd(skillContent);
        const targetSkillId =
          existingConfig?.id ?? createdSkillIdRef.current;

        const description = formData.description.trim();
        const savedDescription = initialSnapshotRef.current.description.trim();

        const configData: CreateAgentSkillInput = {
          name: formData.name.trim(),
          // Preserve a frontmatter-derived description unless the field was cleared.
          description: targetSkillId
            ? description || (savedDescription ? "" : undefined)
            : description || parsed.description || undefined,
          category: formData.category,
          tasks: [
            {
              display_text: formData.name.trim(),
              llm_prompt: parsed.body || skillContent,
              subagent: "user_input",
            },
          ],
          is_quick_start: true,
          difficulty: formData.difficulty,
          thumbnail: formData.thumbnail,
          skill_content: skillContent,
          metadata: {
            tags: tags.length > 0 ? tags : undefined,
            allowed_tools: allowedTools.length > 0 ? allowedTools : undefined,
            input_variables:
              inputVariables.length > 0 ? inputVariables : undefined,
          },
          visibility,
          shared_with_teams:
            visibility === "team" ? selectedTeamIds : undefined,
          ancillary_files:
            isEditMode || Object.keys(ancillaryFiles).length > 0
              ? ancillaryFiles
              : undefined,
          ...(extras ?? {}),
        };

        const submittedSnapshot = {
          name: configData.name,
          description,
          category: formData.category,
          difficulty: formData.difficulty,
          thumbnail: formData.thumbnail,
          tags: [...tags],
          skillContent,
          visibility,
          selectedTeamIds: [...selectedTeamIds],
          allowedTools: [...allowedTools],
          inputVariables: inputVariables.map((variable) => ({ ...variable })),
          ancillaryFiles: { ...ancillaryFiles },
        };

        let savedId: string;
        let created = false;

        if (targetSkillId) {
          await updateSkill(targetSkillId, configData);
          savedId = targetSkillId;
        } else {
          savedId = await createSkill(configData);
          created = true;
        }
        if (formResetVersionRef.current !== submitResetVersion) {
          return;
        }
        if (created) {
          createdSkillIdRef.current = savedId;
        }

        initialSnapshotRef.current = submittedSnapshot;
        setSubmitStatus("success");
        setSaved(true);
        toast(isEditMode ? "Skill updated!" : "Skill created!", "success");

        if (
          createdSkillIdRef.current &&
          !creationCompletionDeliveredRef.current
        ) {
          // A successful retry can finish the original creation flow.
          setPendingCreationId(savedId);
        } else if (!created && onSuccess) {
          setPendingUpdateId(savedId);
        }
      } catch (error: unknown) {
        if (formResetVersionRef.current !== submitResetVersion) {
          return;
        }

        // Failed saves must never trigger deferred navigation.
        setPendingCreationId(undefined);
        setPendingUpdateId(undefined);

        const message =
          error instanceof Error ? error.message : "Failed to save skill";
        console.error("Error saving skill:", error);
        setSubmitStatus("error");
        toast(`Error: ${message}`, "error", 5000);
      } finally {
        if (formResetVersionRef.current === submitResetVersion) {
          submittingRef.current = false;
          setIsSubmitting(false);
        }
      }
    },
    [
      validateForm,
      skillContent,
      formData,
      tags,
      allowedTools,
      inputVariables,
      visibility,
      selectedTeamIds,
      ancillaryFiles,
      isEditMode,
      existingConfig,
      updateSkill,
      createSkill,
      toast,
      onSuccess,
    ],
  );

  // ---- Reset when `existingConfig` reference changes -------------------
  // The legacy Builder ran an "open + existingConfig changed → re-seed
  // every state slice + rebuild snapshot" effect. We co-locate it with the
  // hook so the new Workspace gets the same behaviour for free.
  const resetForConfig = useCallback((next?: AgentSkill) => {
    formResetVersionRef.current += 1;
    createdSkillIdRef.current = undefined;
    creationCompletionDeliveredRef.current = false;
    setPendingCreationId(undefined);
    setPendingUpdateId(undefined);
    const md = resolvePersistedSkillMarkdownForEditor(next);
    const allowed = initialAllowedTools(next);
    const tagsNext = next?.metadata?.tags || [];
    const teamsNext = next?.shared_with_teams || [];
    const visNext: SkillVisibility = next?.visibility || "private";
    const varsNext = next?.metadata?.input_variables || [];
    const ancNext = next?.ancillary_files || {};

    setFormData({
      name: next?.name || DEFAULT_FORM.name,
      description: next?.description || DEFAULT_FORM.description,
      category: next?.category || DEFAULT_FORM.category,
      difficulty:
        (next?.difficulty as WorkflowDifficulty) || DEFAULT_FORM.difficulty,
      thumbnail: next?.thumbnail || DEFAULT_FORM.thumbnail,
    });
    setTags(tagsNext);
    setInputVariables(varsNext);
    setSkillContent(md);
    setVisibility(visNext);
    setSelectedTeamIds(teamsNext);
    setAllowedTools(allowed);
    setAncillaryFiles(ancNext);
    setErrors({});
    setSubmitStatus("idle");
    submittingRef.current = false;
    setIsSubmitting(false);
    setShowDiscardConfirm(false);
    setSaved(false);
    initialSnapshotRef.current = {
      name: next?.name || DEFAULT_FORM.name,
      description: next?.description || DEFAULT_FORM.description,
      category: next?.category || DEFAULT_FORM.category,
      difficulty:
        (next?.difficulty as WorkflowDifficulty) || DEFAULT_FORM.difficulty,
      thumbnail: next?.thumbnail || DEFAULT_FORM.thumbnail,
      tags: tagsNext,
      skillContent: md,
      visibility: visNext,
      selectedTeamIds: teamsNext,
      allowedTools: allowed,
      inputVariables: varsNext,
      ancillaryFiles: ancNext,
    };
  }, []);

  // Re-seed when caller switches to a different skill (by id) or toggles
  // between create-mode (undefined) and edit-mode. We deliberately compare
  // by `id` rather than by object reference so callers that re-create the
  // `existingConfig` POJO on every render (a common pattern) don't trigger
  // a render loop.
  const lastConfigIdRef = useRef<string | undefined>(existingConfig?.id);
  useEffect(() => {
    const nextId = existingConfig?.id;
    if (lastConfigIdRef.current !== nextId) {
      lastConfigIdRef.current = nextId;
      resetForConfig(existingConfig);
    }
  }, [existingConfig, resetForConfig]);

  // Complete creation only when no unsaved edits remain.
  useEffect(() => {
    if (!pendingCreationId || isDirty || isSubmitting) return;

    const resetVersion = formResetVersionRef.current;

    const timer = setTimeout(() => {
      if (
        formResetVersionRef.current !== resetVersion ||
        submittingRef.current
      ) {
        return;
      }

      setPendingCreationId(undefined);
      creationCompletionDeliveredRef.current = true;
      onSuccessRef.current?.({
        id: pendingCreationId,
        created: true,
      });
    }, 1200);

    return () => clearTimeout(timer);
  }, [pendingCreationId, isDirty, isSubmitting]);
  // Complete a normal Skill update only when no unsaved edits remain.
  useEffect(() => {
    if (!pendingUpdateId || isDirty || isSubmitting) return;

    const resetVersion = formResetVersionRef.current;

    const timer = setTimeout(() => {
      if (
        formResetVersionRef.current !== resetVersion ||
        submittingRef.current
      ) {
        return;
      }

      setPendingUpdateId(undefined);
      onSuccessRef.current?.({
        id: pendingUpdateId,
        created: false,
      });
    }, 1200);

    return () => clearTimeout(timer);
  }, [pendingUpdateId, isDirty, isSubmitting]);
  // Helper for the Builder's tools↔frontmatter sync effect — see Builder use site.
  // Exporting `updateAllowedToolsInFrontmatter` consumers can wire it directly.
  void updateAllowedToolsInFrontmatter;

  return {
    isEditMode,
    formData,
    setFormData,
    tags,
    setTags,
    visibility,
    setVisibility,
    selectedTeamIds,
    setSelectedTeamIds,
    inputVariables,
    setInputVariables,
    allowedTools,
    setAllowedTools,
    skillContent,
    setSkillContent,
    setSkillContentAndSyncTools,
    ancillaryFiles,
    setAncillaryFiles,
    ancillaryTotalBytes,
    ancillaryOverLimit,
    errors,
    setErrors,
    isSubmitting,
    submitStatus,
    validateForm,
    handleSubmit,
    cancelPendingNavigation,
    isDirty,
    saved,
    showDiscardConfirm,
    guardedClose,
    confirmDiscard,
    cancelDiscard,
    resetForConfig,
    toolSyncRef,
  };
}
