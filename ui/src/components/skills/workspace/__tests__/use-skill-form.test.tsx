/**
 * Tests for useSkillForm — the single-source-of-truth hook for the Skill
 * authoring form. Mirrors the behavioural assertions that previously existed
 * inline in the legacy `SkillsBuilderEditor` so we don't lose coverage when
 * the Builder is decomposed into smaller components.
 */

import React from "react";
import { renderHook, act, waitFor } from "@testing-library/react";

import { useSkillForm } from "../use-skill-form";
import type { AgentSkill } from "@/types/agent-skill";

// ---------------------------------------------------------------------------
// Mocks — keep the hook unit-pure (no Mongo, no toasts on screen).
// ---------------------------------------------------------------------------

// `createSkill` resolves with the persisted id so callers can navigate to
// the new skill / kick off post-create side-effects (scan trigger, etc).
const mockCreateSkill = jest.fn().mockResolvedValue("new-skill-id");
const mockUpdateSkill = jest.fn().mockResolvedValue(undefined);

jest.mock("@/store/agent-skills-store", () => ({
  useAgentSkillsStore: () => ({
    createSkill: (...a: unknown[]) => mockCreateSkill(...a),
    updateSkill: (...a: unknown[]) => mockUpdateSkill(...a),
  }),
}));

const mockToast = jest.fn();
jest.mock("@/components/ui/toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

beforeEach(() => {
  mockCreateSkill.mockClear();
  mockUpdateSkill.mockClear();
  mockToast.mockClear();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeExisting(overrides: Partial<AgentSkill> = {}): AgentSkill {
  return {
    id: "sk-1",
    name: "Existing Skill",
    description: "An existing skill",
    category: "Operations",
    tasks: [],
    owner_id: "owner@example.com",
    is_system: false,
    created_at: new Date(),
    updated_at: new Date(),
    visibility: "private",
    skill_content: "---\nname: existing-skill\n---\nbody",
    metadata: { tags: ["a", "b"], allowed_tools: ["foo"] },
    ...overrides,
  } as AgentSkill;
}

// ---------------------------------------------------------------------------
// Initialisation
// ---------------------------------------------------------------------------

describe("useSkillForm — initialisation", () => {
  it("defaults are sane in create mode", () => {
    const { result } = renderHook(() => useSkillForm({}));
    expect(result.current.isEditMode).toBe(false);
    expect(result.current.formData.name).toBe("");
    expect(result.current.formData.category).toBe("Custom");
    expect(result.current.formData.thumbnail).toBe("Zap");
    expect(result.current.tags).toEqual([]);
    expect(result.current.visibility).toBe("private");
    expect(result.current.selectedTeamIds).toEqual([]);
    expect(result.current.allowedTools).toEqual([]);
    expect(result.current.inputVariables).toEqual([]);
    expect(result.current.ancillaryFiles).toEqual({});
    expect(result.current.isDirty).toBe(false);
    expect(result.current.errors).toEqual({});
    expect(result.current.isSubmitting).toBe(false);
  });

  it("hydrates from existing config in edit mode", () => {
    const cfg = makeExisting({
      ancillary_files: { "examples/foo.json": "{}" },
      shared_with_teams: ["team-1"],
      visibility: "team",
    });
    const { result } = renderHook(() => useSkillForm({ existingConfig: cfg }));
    expect(result.current.isEditMode).toBe(true);
    expect(result.current.formData.name).toBe("Existing Skill");
    expect(result.current.tags).toEqual(["a", "b"]);
    expect(result.current.visibility).toBe("team");
    expect(result.current.selectedTeamIds).toEqual(["team-1"]);
    expect(result.current.ancillaryFiles).toEqual({
      "examples/foo.json": "{}",
    });
    // allowedTools should fall back to metadata when frontmatter has none.
    expect(result.current.allowedTools).toEqual(["foo"]);
  });
});

// ---------------------------------------------------------------------------
// Dirty state
// ---------------------------------------------------------------------------

describe("useSkillForm — dirty tracking", () => {
  it("returns to clean when a supporting file is deleted and restored", () => {
    const { result } = renderHook(() =>
      useSkillForm({
        existingConfig: makeExisting({
          ancillary_files: {
            "notes.txt": "Original notes",
            "config.txt": "Original config",
          },
        }),
      }),
    );

    expect(result.current.isDirty).toBe(false);

    act(() => {
      result.current.setAncillaryFiles({
        "config.txt": "Original config",
      });
    });

    expect(result.current.isDirty).toBe(true);

    act(() => {
      result.current.setAncillaryFiles({
        "config.txt": "Original config",
        "notes.txt": "Original notes",
      });
    });

    expect(result.current.isDirty).toBe(false);
  });

  it("returns to clean when changes are reverted", () => {
    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting() }),
    );

    expect(result.current.isDirty).toBe(false);

    act(() => {
      result.current.setFormData((f) => ({ ...f, name: "Changed Name" }));
    });

    expect(result.current.isDirty).toBe(true);

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "Existing Skill",
      }));
    });

    expect(result.current.isDirty).toBe(false);
  });

  it("flips isDirty when name changes", () => {
    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting() }),
    );
    expect(result.current.isDirty).toBe(false);
    act(() => {
      result.current.setFormData((f) => ({ ...f, name: "Renamed" }));
    });
    expect(result.current.isDirty).toBe(true);
  });

  it("flips isDirty when ancillary_files content changes", () => {
    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting() }),
    );

    expect(result.current.isDirty).toBe(false);

    act(() => {
      result.current.setAncillaryFiles({ "x.txt": "hello" });
    });

    expect(result.current.ancillaryFiles).toEqual({ "x.txt": "hello" });
    expect(result.current.isDirty).toBe(true);
  });

  it("guardedClose opens discard confirm when dirty, otherwise closes", () => {
    const onClose = jest.fn();
    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting(), onClose }),
    );
    act(() => result.current.guardedClose());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(result.current.showDiscardConfirm).toBe(false);

    act(() => result.current.setFormData((f) => ({ ...f, name: "Renamed" })));
    act(() => result.current.guardedClose());
    expect(result.current.showDiscardConfirm).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1); // still only once

    act(() => result.current.confirmDiscard());
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

describe("useSkillForm — validation", () => {
  it("requires name (skill content is pre-populated with a blank template)", () => {
    const { result } = renderHook(() => useSkillForm({}));
    let ok!: boolean;
    act(() => {
      ok = result.current.validateForm();
    });
    expect(ok).toBe(false);
    expect(result.current.errors.name).toBeDefined();
    // category defaults to "Custom" and skillContent to a non-empty template,
    // so neither is flagged for an unmodified create form.
    expect(result.current.errors.category).toBeUndefined();
    expect(result.current.errors.skillContent).toBeUndefined();
  });

  it("flags skillContent when content is explicitly cleared", () => {
    const { result } = renderHook(() => useSkillForm({}));
    act(() => {
      result.current.setFormData((f) => ({ ...f, name: "Has name" }));
      result.current.setSkillContent("   ");
    });
    let ok!: boolean;
    act(() => {
      ok = result.current.validateForm();
    });
    expect(ok).toBe(false);
    expect(result.current.errors.skillContent).toBeDefined();
  });

  it("requires teams when visibility=team", () => {
    const { result } = renderHook(() =>
      useSkillForm({
        existingConfig: makeExisting({
          visibility: "team",
          shared_with_teams: [],
        }),
      }),
    );
    act(() => {
      result.current.setFormData((f) => ({ ...f, name: "Has name" }));
      result.current.setSkillContent("body");
    });
    let ok!: boolean;
    act(() => {
      ok = result.current.validateForm();
    });
    expect(ok).toBe(false);
    expect(result.current.errors.teams).toBeDefined();

    act(() => result.current.setSelectedTeamIds(["t-1"]));
    act(() => {
      ok = result.current.validateForm();
    });
    expect(ok).toBe(true);
    expect(result.current.errors.teams).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Tools↔frontmatter helper
// ---------------------------------------------------------------------------

describe("useSkillForm — setSkillContentAndSyncTools", () => {
  it("parses allowed-tools from frontmatter and sets the tools list", () => {
    const { result } = renderHook(() => useSkillForm({}));
    const md = `---\nname: x\nallowed-tools: read, bash\n---\nbody`;
    act(() => result.current.setSkillContentAndSyncTools(md));
    expect(result.current.skillContent).toBe(md);
    expect(result.current.allowedTools).toEqual(["read", "bash"]);
    expect(result.current.toolSyncRef.current).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Submit — create / update / failure
// ---------------------------------------------------------------------------

describe("useSkillForm — handleSubmit", () => {
  function setupWithMinimalValid() {
    const onSuccess = jest.fn();
    const { result } = renderHook(() => useSkillForm({ onSuccess }));
    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "New Skill",
      }));
      result.current.setSkillContent("Hello body");
    });
    return { result, onSuccess };
  }

  it("creates via store when no existingConfig", async () => {
    const { result, onSuccess } = setupWithMinimalValid();
    await act(async () => {
      await result.current.handleSubmit();
    });
    expect(mockCreateSkill).toHaveBeenCalledTimes(1);
    expect(mockUpdateSkill).not.toHaveBeenCalled();
    expect(result.current.submitStatus).toBe("success");
    expect(result.current.saved).toBe(true);
    // onSuccess fires on a 1.2s timer; flush by spec. Payload must
    // include the persisted id + `created: true` so the workspace shell
    // can navigate to the new skill and kick off a scan — regressing
    // either field strands the user on an unsaved-looking draft.
    await waitFor(
      () => {
        expect(onSuccess).toHaveBeenCalledWith({
          id: "new-skill-id",
          created: true,
        });
      },
      { timeout: 2500 },
    );
  });

  describe("saving again before creation redirects", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it.each(["pending file edit", "immediate repeat Save", "pending description edit"])(
      "preserves the correct description after creation (%s)",
      async (scenario) => {
        let finishCreate!: (id: string) => void;
        const pendingCreate = new Promise<string>((resolve) => {
          finishCreate = resolve;
        });
        mockCreateSkill.mockReturnValueOnce(pendingCreate);
        const { result, onSuccess } = setupWithMinimalValid();
        act(() => {
          result.current.setSkillContent(
            "---\nname: example\ndescription: From frontmatter\n---\n\nBody",
          );
        });
        expect(result.current.formData.description).toBe("");
        let saving!: Promise<void>;
        act(() => {
          saving = result.current.handleSubmit();
        });
        expect(mockCreateSkill).toHaveBeenCalledWith(
          expect.objectContaining({ description: "From frontmatter" }),
        );

        if (scenario === "pending file edit") {
          act(() => result.current.setAncillaryFiles({ "notes.txt": "New" }));
        } else if (scenario === "pending description edit") {
          act(() => {
            result.current.setFormData((f) => ({ ...f, description: "Explicit" }));
          });
        }
        await act(async () => {
          finishCreate("new-skill-id");
          await saving;
        });
        expect(result.current.isDirty).toBe(scenario !== "immediate repeat Save");
        expect(onSuccess).not.toHaveBeenCalled();
        await act(async () => {
          await result.current.handleSubmit();
        });
        expect(mockCreateSkill).toHaveBeenCalledTimes(1);
        expect(mockUpdateSkill).toHaveBeenCalledTimes(1);
        const [id, payload] = mockUpdateSkill.mock.calls[0];
        const updates = JSON.parse(JSON.stringify(payload));
        expect(id).toBe("new-skill-id");
        expect(result.current.isDirty).toBe(false);
        if (scenario === "pending file edit") {
          expect(updates.ancillary_files).toEqual({ "notes.txt": "New" });
        }
        if (scenario === "pending description edit") {
          expect(updates.description).toBe("Explicit");
          act(() => {
            result.current.setFormData((f) => ({ ...f, description: "" }));
          });
          expect(result.current.isDirty).toBe(true);
          await act(async () => {
            await result.current.handleSubmit();
          });
          expect(mockUpdateSkill).toHaveBeenCalledTimes(2);
          const [clearId, clearPayload] = mockUpdateSkill.mock.calls[1];
          expect(clearId).toBe(id);
          expect(JSON.parse(JSON.stringify(clearPayload))).toHaveProperty(
            "description",
            "",
          );
          expect(result.current.isDirty).toBe(false);
        } else {
          expect(updates).not.toHaveProperty("description");
        }
      },
    );
  });

  it("does not navigate when files change during Skill creation", async () => {
    jest.useFakeTimers();

    try {
      let finishCreate!: (id: string) => void;
      const pendingCreate = new Promise<string>((resolve) => {
        finishCreate = resolve;
      });
      mockCreateSkill.mockImplementationOnce(() => pendingCreate);

      const onSuccess = jest.fn();
      const { result, unmount } = renderHook(() => useSkillForm({ onSuccess }));

      act(() => {
        result.current.setFormData((f) => ({
          ...f,
          name: "New Skill",
        }));
        result.current.setSkillContent("Skill body");
        result.current.setAncillaryFiles({
          "notes.txt": "Version A",
        });
      });

      let savePromise!: Promise<void>;
      act(() => {
        savePromise = result.current.handleSubmit();
      });

      expect(mockCreateSkill).toHaveBeenCalledWith(
        expect.objectContaining({
          ancillary_files: { "notes.txt": "Version A" },
        }),
      );

      act(() => {
        result.current.setAncillaryFiles({
          "notes.txt": "Version B",
        });
      });

      await act(async () => {
        finishCreate("new-skill-id");
        await savePromise;
      });

      expect(result.current.ancillaryFiles).toEqual({
        "notes.txt": "Version B",
      });
      expect(result.current.isDirty).toBe(true);

      await act(async () => {
        jest.advanceTimersByTime(1500);
      });

      expect(onSuccess).not.toHaveBeenCalled();

      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it("updates the newly created Skill when saving pending edits", async () => {
    const { result } = renderHook(() => useSkillForm());

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "New Skill",
      }));
      result.current.setSkillContent("Skill body");
      result.current.setAncillaryFiles({
        "notes.txt": "Version A",
      });
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    act(() => {
      result.current.setAncillaryFiles({
        "notes.txt": "Version B",
      });
    });
    expect(result.current.isDirty).toBe(true);

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockCreateSkill).toHaveBeenCalledTimes(1);
    expect(mockUpdateSkill).toHaveBeenCalledWith(
      "new-skill-id",
      expect.objectContaining({
        ancillary_files: { "notes.txt": "Version B" },
      }),
    );
    expect(result.current.isDirty).toBe(false);
  });
  it("cancels pending creation navigation when another Save begins review", async () => {
    jest.useFakeTimers();

    try {
      const onSuccess = jest.fn();
      const { result, unmount } = renderHook(() =>
        useSkillForm({ onSuccess }),
      );

      act(() => {
        result.current.setFormData((f) => ({
          ...f,
          name: "New Skill",
        }));
        result.current.setSkillContent("Skill body");
      });

      await act(async () => {
        await result.current.handleSubmit();
      });

      expect(mockCreateSkill).toHaveBeenCalledTimes(1);
      expect(onSuccess).not.toHaveBeenCalled();

      // Workspace calls this as soon as Save starts,
      // before blocking AI Review finishes.
      act(() => {
        result.current.cancelPendingNavigation();
      });

      await act(async () => {
        jest.advanceTimersByTime(1500);
      });

      // The earlier creation timer must not navigate.
      expect(onSuccess).not.toHaveBeenCalled();

      // A successful Save can complete the original creation flow.
      await act(async () => {
        await result.current.handleSubmit();
      });

      expect(mockCreateSkill).toHaveBeenCalledTimes(1);
      expect(mockUpdateSkill).toHaveBeenCalledWith(
        "new-skill-id",
        expect.anything(),
      );

      await act(async () => {
        jest.advanceTimersByTime(1500);
      });

      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(onSuccess).toHaveBeenCalledWith({
        id: "new-skill-id",
        created: true,
      });

      unmount();
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });
  it("completes creation once after pending edits are saved", async () => {
    jest.useFakeTimers();

    try {
      let finishCreate!: (id: string) => void;
      mockCreateSkill.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishCreate = resolve;
          }),
      );

      const onSuccess = jest.fn();
      const { result, unmount } = renderHook(() => useSkillForm({ onSuccess }));

      act(() => {
        result.current.setFormData((f) => ({
          ...f,
          name: "New Skill",
        }));
        result.current.setSkillContent("Skill body");
        result.current.setAncillaryFiles({
          "notes.txt": "Version A",
        });
      });

      let createPromise!: Promise<void>;
      act(() => {
        createPromise = result.current.handleSubmit();
      });

      act(() => {
        result.current.setAncillaryFiles({
          "notes.txt": "Version B",
        });
      });

      await act(async () => {
        finishCreate("new-skill-id");
        await createPromise;
      });

      expect(result.current.isDirty).toBe(true);

      await act(async () => {
        jest.advanceTimersByTime(1500);
      });
      expect(onSuccess).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.handleSubmit();
      });

      expect(mockCreateSkill).toHaveBeenCalledTimes(1);
      expect(mockUpdateSkill).toHaveBeenCalledWith(
        "new-skill-id",
        expect.objectContaining({
          ancillary_files: { "notes.txt": "Version B" },
        }),
      );
      expect(result.current.isDirty).toBe(false);

      await act(async () => {
        jest.advanceTimersByTime(1500);
      });

      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(onSuccess).toHaveBeenCalledWith({
        id: "new-skill-id",
        created: true,
      });

      unmount();
    } finally {
      jest.useRealTimers();
    }
  });
  it("does not navigate after a failed follow-up Save on a new Skill", async () => {
    jest.useFakeTimers();

    try {
      let finishCreate!: (id: string) => void;

      mockCreateSkill.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishCreate = resolve;
          }),
      );

      const onSuccess = jest.fn();
      const { result, unmount } = renderHook(() =>
        useSkillForm({ onSuccess }),
      );

      act(() => {
        result.current.setFormData((f) => ({
          ...f,
          name: "New Skill",
        }));
        result.current.setSkillContent("Skill body");
        result.current.setAncillaryFiles({
          "notes.txt": "Version A",
        });
      });

      let createPromise!: Promise<void>;

      act(() => {
        createPromise = result.current.handleSubmit();
      });

      // Edit the supporting file while creation is pending.
      act(() => {
        result.current.setAncillaryFiles({
          "notes.txt": "Version B",
        });
      });

      await act(async () => {
        finishCreate("new-skill-id");
        await createPromise;
      });

      expect(result.current.isDirty).toBe(true);
      expect(onSuccess).not.toHaveBeenCalled();

      // The follow-up update fails.
      mockUpdateSkill.mockRejectedValueOnce(new Error("Save failed"));

      await act(async () => {
        await result.current.handleSubmit();
      });

      expect(result.current.submitStatus).toBe("error");
      expect(onSuccess).not.toHaveBeenCalled();

      // Revert to the last successfully saved content.
      act(() => {
        result.current.setAncillaryFiles({
          "notes.txt": "Version A",
        });
      });

      expect(result.current.isDirty).toBe(false);

      await act(async () => {
        jest.advanceTimersByTime(1500);
      });

      // Becoming clean must NOT trigger navigation after a failed Save.
      expect(onSuccess).not.toHaveBeenCalled();

      // Restore the intended edit and retry.
      act(() => {
        result.current.setAncillaryFiles({
          "notes.txt": "Version B",
        });
      });

      await act(async () => {
        await result.current.handleSubmit();
      });

      expect(mockCreateSkill).toHaveBeenCalledTimes(1);
      expect(mockUpdateSkill).toHaveBeenCalledTimes(2);

      expect(mockUpdateSkill).toHaveBeenLastCalledWith(
        "new-skill-id",
        expect.objectContaining({
          ancillary_files: { "notes.txt": "Version B" },
        }),
      );

      expect(result.current.submitStatus).toBe("success");
      expect(result.current.isDirty).toBe(false);

      await act(async () => {
        jest.advanceTimersByTime(1500);
      });

      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(onSuccess).toHaveBeenCalledWith({
        id: "new-skill-id",
        created: true,
      });

      unmount();
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });
  it("does not navigate if an existing Skill changes after saving", async () => {
    jest.useFakeTimers();

    try {
      const onSuccess = jest.fn();

      const { result, unmount } = renderHook(() =>
        useSkillForm({
          existingConfig: makeExisting(),
          onSuccess,
        }),
      );

      act(() => {
        result.current.setAncillaryFiles({
          "notes.txt": "Version A",
        });
      });

      await act(async () => {
        await result.current.handleSubmit();
      });

      expect(result.current.isDirty).toBe(false);

      act(() => {
        result.current.setAncillaryFiles({
          "notes.txt": "Version B",
        });
      });

      expect(result.current.isDirty).toBe(true);

      await act(async () => {
        jest.advanceTimersByTime(1500);
      });

      expect(onSuccess).not.toHaveBeenCalled();

      unmount();
    } finally {
      jest.useRealTimers();
    }
  });
  it("does not navigate after a later save fails", async () => {
    jest.useFakeTimers();

    try {
      const onSuccess = jest.fn();

      const { result, unmount } = renderHook(() =>
        useSkillForm({
          existingConfig: makeExisting(),
          onSuccess,
        }),
      );

      act(() => {
        result.current.setAncillaryFiles({
          "notes.txt": "Version A",
        });
      });

      await act(async () => {
        await result.current.handleSubmit();
      });

      act(() => {
        result.current.setAncillaryFiles({
          "notes.txt": "Version B",
        });
      });

      mockUpdateSkill.mockRejectedValueOnce(new Error("Save failed"));

      await act(async () => {
        await result.current.handleSubmit();
      });

      expect(result.current.submitStatus).toBe("error");
      expect(result.current.isDirty).toBe(true);

      await act(async () => {
        jest.advanceTimersByTime(1500);
      });

      expect(onSuccess).not.toHaveBeenCalled();

      // Reverting edits after a failed save must not trigger stale navigation.
      act(() => {
        result.current.setAncillaryFiles({
          "notes.txt": "Version A",
        });
      });

      expect(result.current.isDirty).toBe(false);

      await act(async () => {
        jest.advanceTimersByTime(1500);
      });

      expect(onSuccess).not.toHaveBeenCalled();

      unmount();
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });
  it("does not call onSuccess after the form unmounts", async () => {
    jest.useFakeTimers();

    try {
      const onSuccess = jest.fn();
      const { result, unmount } = renderHook(() => useSkillForm({ onSuccess }));

      act(() => {
        result.current.setFormData((f) => ({
          ...f,
          name: "New Skill",
        }));
        result.current.setSkillContent("Hello body");
      });

      await act(async () => {
        await result.current.handleSubmit();
      });

      expect(mockCreateSkill).toHaveBeenCalledTimes(1);
      expect(onSuccess).not.toHaveBeenCalled();

      unmount();

      await act(async () => {
        jest.advanceTimersByTime(1200);
      });

      expect(onSuccess).not.toHaveBeenCalled();
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it("updates via store when existingConfig is set", async () => {
    const cfg = makeExisting();
    const onSuccess = jest.fn();
    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: cfg, onSuccess }),
    );
    act(() => {
      result.current.setFormData((f) => ({ ...f, name: "Renamed" }));
    });
    await act(async () => {
      await result.current.handleSubmit();
    });
    expect(mockUpdateSkill).toHaveBeenCalledTimes(1);
    expect(mockUpdateSkill.mock.calls[0][0]).toBe("sk-1");
    // Update path must echo the existing id and report `created: false`
    // so the workspace shell stays put instead of navigating away.
    await waitFor(
      () => {
        expect(onSuccess).toHaveBeenCalledWith({
          id: "sk-1",
          created: false,
        });
      },
      { timeout: 2500 },
    );
  });

  it("sends an empty description when clearing an existing description", async () => {
    const { result } = renderHook(() =>
      useSkillForm({
        existingConfig: makeExisting({
          description: "Original description",
        }),
      }),
    );

    act(() => {
      result.current.setSkillContent(`---
name: existing-skill
description: Original description
---
# Existing Skill

Original body.
`);

      result.current.setFormData((f) => ({
        ...f,
        description: "",
      }));
    });

    expect(result.current.isDirty).toBe(true);

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledWith(
      "sk-1",
      expect.objectContaining({
        description: "",
      }),
    );

    expect(result.current.isDirty).toBe(false);
  });

  it("recognizes a trimmed description after saving", async () => {
    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting() }),
    );

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        description: "  Updated description  ",
      }));
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledWith(
      "sk-1",
      expect.objectContaining({
        description: "Updated description",
      }),
    );

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        description: "Updated description",
      }));
    });

    expect(result.current.isDirty).toBe(false);
  });

  it("recognizes normalized saved values after a successful save", async () => {
    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting() }),
    );

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "  Renamed Skill  ",
      }));
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledWith(
      "sk-1",
      expect.objectContaining({ name: "Renamed Skill" }),
    );

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "Renamed Skill",
      }));
    });

    expect(result.current.isDirty).toBe(false);
  });

  it("sends an empty supporting-file map when the last file is removed", async () => {
    const { result } = renderHook(() =>
      useSkillForm({
        existingConfig: makeExisting({
          ancillary_files: { "notes.txt": "Original content" },
        }),
      }),
    );

    expect(result.current.isDirty).toBe(false);

    act(() => {
      result.current.setAncillaryFiles({});
    });

    expect(result.current.isDirty).toBe(true);

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledWith(
      "sk-1",
      expect.objectContaining({
        ancillary_files: {},
      }),
    );

    expect(result.current.isDirty).toBe(false);
  });

  it("tracks supporting-file changes after saving", async () => {
    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting() }),
    );

    act(() => {
      result.current.setAncillaryFiles({ "notes.txt": "Version 1" });
    });

    expect(result.current.isDirty).toBe(true);

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledWith(
      "sk-1",
      expect.objectContaining({
        ancillary_files: { "notes.txt": "Version 1" },
      }),
    );
    expect(result.current.isDirty).toBe(false);

    act(() => {
      result.current.setAncillaryFiles({ "notes.txt": "Version 2" });
    });

    expect(result.current.isDirty).toBe(true);
  });

  it("updates the saved baseline after consecutive saves", async () => {
    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting() }),
    );

    act(() => {
      result.current.setFormData((f) => ({ ...f, name: "First Edit" }));
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(result.current.isDirty).toBe(false);

    act(() => {
      result.current.setFormData((f) => ({ ...f, name: "Second Edit" }));
    });

    expect(result.current.isDirty).toBe(true);

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledTimes(2);
    expect(result.current.isDirty).toBe(false);

    act(() => {
      result.current.setFormData((f) => ({ ...f, name: "First Edit" }));
    });

    expect(result.current.isDirty).toBe(true);
  });

  it("detects new edits after a successful save", async () => {
    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting() }),
    );

    act(() => {
      result.current.setFormData((f) => ({ ...f, name: "Renamed Skill" }));
    });

    expect(result.current.isDirty).toBe(true);

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledTimes(1);
    expect(result.current.isDirty).toBe(false);

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "Renamed Again",
      }));
    });

    expect(result.current.isDirty).toBe(true);
  });

  it("prevents duplicate submissions while a save is pending", async () => {
    let finishSave!: () => void;
    const pendingSave = new Promise<void>((resolve) => {
      finishSave = resolve;
    });

    mockUpdateSkill.mockImplementationOnce(() => pendingSave);

    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting() }),
    );

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "Updated Skill",
      }));
    });

    let firstSave!: Promise<void>;
    let secondSave!: Promise<void>;

    act(() => {
      firstSave = result.current.handleSubmit();
      secondSave = result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledTimes(1);
    expect(result.current.isSubmitting).toBe(true);

    await act(async () => {
      finishSave();
      await Promise.all([firstSave, secondSave]);
    });

    expect(result.current.isSubmitting).toBe(false);
    expect(result.current.isDirty).toBe(false);
  });

  it("keeps edits made during a pending save dirty", async () => {
    let finishSave!: () => void;
    const pendingSave = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    mockUpdateSkill.mockImplementationOnce(() => pendingSave);

    const { result } = renderHook(() =>
      useSkillForm({ existingConfig: makeExisting() }),
    );

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "First Edit",
      }));
    });

    let savePromise!: Promise<void>;
    act(() => {
      savePromise = result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledWith(
      "sk-1",
      expect.objectContaining({ name: "First Edit" }),
    );

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "Second Edit",
      }));
    });

    await act(async () => {
      finishSave();
      await savePromise;
    });

    expect(result.current.formData.name).toBe("Second Edit");
    expect(result.current.isDirty).toBe(true);
  });

  it("does not overwrite another skill's baseline when an old save completes", async () => {
    let finishSave!: () => void;
    const pendingSave = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    mockUpdateSkill.mockImplementationOnce(() => pendingSave);

    const firstSkill = makeExisting();
    const secondSkill = makeExisting({
      id: "sk-2",
      name: "Second Skill",
    });

    const { result, rerender } = renderHook(
      ({ config }) => useSkillForm({ existingConfig: config }),
      { initialProps: { config: firstSkill } },
    );

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "First Skill Edited",
      }));
    });

    let savePromise!: Promise<void>;
    act(() => {
      savePromise = result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledWith(
      "sk-1",
      expect.objectContaining({ name: "First Skill Edited" }),
    );

    rerender({ config: secondSkill });

    expect(result.current.formData.name).toBe("Second Skill");
    expect(result.current.isDirty).toBe(false);

    await act(async () => {
      finishSave();
      await savePromise;
    });

    expect(result.current.formData.name).toBe("Second Skill");
    expect(result.current.isDirty).toBe(false);
  });

  it("allows saving a new skill while the previous skill's save is pending", async () => {
    let finishOldSave!: () => void;
    const oldSave = new Promise<void>((resolve) => {
      finishOldSave = resolve;
    });

    mockUpdateSkill.mockImplementationOnce(() => oldSave);

    const firstSkill = makeExisting();
    const secondSkill = makeExisting({
      id: "sk-2",
      name: "Second Skill",
    });

    const { result, rerender } = renderHook(
      ({ config }) => useSkillForm({ existingConfig: config }),
      { initialProps: { config: firstSkill } },
    );

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "First Skill Edited",
      }));
    });

    let firstSave!: Promise<void>;
    act(() => {
      firstSave = result.current.handleSubmit();
    });

    rerender({ config: secondSkill });

    act(() => {
      result.current.setFormData((f) => ({
        ...f,
        name: "Second Skill Edited",
      }));
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockUpdateSkill).toHaveBeenCalledTimes(2);
    expect(mockUpdateSkill).toHaveBeenLastCalledWith(
      "sk-2",
      expect.objectContaining({ name: "Second Skill Edited" }),
    );
    expect(result.current.isDirty).toBe(false);

    await act(async () => {
      finishOldSave();
      await firstSave;
    });

    expect(result.current.formData.name).toBe("Second Skill Edited");
    expect(result.current.isDirty).toBe(false);
  });

  it("aborts when validation fails (no store call)", async () => {
    const { result } = renderHook(() => useSkillForm({}));
    await act(async () => {
      await result.current.handleSubmit();
    });
    expect(mockCreateSkill).not.toHaveBeenCalled();
    expect(mockUpdateSkill).not.toHaveBeenCalled();
    expect(result.current.errors.name).toBeDefined();
  });

  it("surfaces server error via toast and submitStatus", async () => {
    mockCreateSkill.mockRejectedValueOnce(new Error("Boom"));
    const { result } = setupWithMinimalValid();
    await act(async () => {
      await result.current.handleSubmit();
    });
    expect(result.current.submitStatus).toBe("error");
    expect(mockToast).toHaveBeenCalledWith(
      expect.stringContaining("Boom"),
      "error",
      5000,
    );
  });

  it("submits ancillary_files when populated", async () => {
    const { result } = setupWithMinimalValid();
    act(() => result.current.setAncillaryFiles({ "x.txt": "hi" }));
    await act(async () => {
      await result.current.handleSubmit();
    });
    expect(mockCreateSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        ancillary_files: { "x.txt": "hi" },
      }),
    );
  });

  it("omits ancillary_files when empty", async () => {
    const { result } = setupWithMinimalValid();
    await act(async () => {
      await result.current.handleSubmit();
    });
    const arg = mockCreateSkill.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.ancillary_files).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Ancillary size limit
// ---------------------------------------------------------------------------

describe("useSkillForm — ancillary size", () => {
  // We deliberately use a single 1 KiB string repeated as the **content
  // value** but check the *byte count* via the hook's exposed total so the
  // assertion stays meaningful without forcing the test process to allocate
  // a real 5 MiB string.
  it("computes ancillaryTotalBytes from value byte sizes", () => {
    const { result } = renderHook(() => useSkillForm({}));
    act(() =>
      result.current.setAncillaryFiles({
        "a.txt": "hello",
        "b.txt": "world!",
      }),
    );
    // "hello" = 5 bytes, "world!" = 6 bytes
    expect(result.current.ancillaryTotalBytes).toBe(11);
    expect(result.current.ancillaryOverLimit).toBe(false);
  });

  it("computes ancillaryOverLimit from threshold (no large allocations)", () => {
    // Synthesise a scenario where one value's byte length exceeds the 5 MiB
    // threshold by mocking Blob's size — avoids allocating millions of chars
    // in the Jest worker.
    const RealBlob = global.Blob;
    class FakeBlob {
      size: number;
      constructor(parts: BlobPart[]) {
        this.size = (parts[0] as string).length === 0 ? 0 : 6 * 1024 * 1024;
      }
    }
    // @ts-expect-error — controlled stub
    global.Blob = FakeBlob;
    try {
      const { result } = renderHook(() => useSkillForm({}));
      act(() => result.current.setAncillaryFiles({ "huge.bin": "x" }));
      expect(result.current.ancillaryOverLimit).toBe(true);
      expect(result.current.ancillaryTotalBytes).toBeGreaterThan(
        5 * 1024 * 1024,
      );
    } finally {
      global.Blob = RealBlob;
    }
  });
});

// Silences unused-import warning in test file
void React;
