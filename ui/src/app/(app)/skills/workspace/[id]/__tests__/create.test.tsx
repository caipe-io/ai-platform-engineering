import { act, fireEvent, render, screen } from "@testing-library/react";

import type { UseSkillFormResult } from "@/components/skills/workspace/use-skill-form";
import { useAgentSkillsStore } from "@/store/agent-skills-store";

import SkillWorkspacePage from "../page";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/auth-guard", () => ({
  AuthGuard: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock("@/components/ui/toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/components/ai-review", () => ({
  useAiReview: () => ({ isBlocking: false }),
  buildLastReview: () => null,
}));
jest.mock("@/components/skills/workspace/tabs/FilesTab", () => ({ FilesTab: () => null }));
jest.mock("@/components/skills/workspace/tabs/OverviewTab", () => ({
  OverviewTab: ({ form }: { form: UseSkillFormResult }) => (
    <button onClick={() => {
      form.setFormData({ ...form.formData, name: "Example" });
      form.setSkillContent("# Example");
    }}>Fill draft</button>
  ),
}));

const originalFetch = global.fetch;
afterEach(() => {
  jest.useRealTimers();
  global.fetch = originalFetch;
  useAgentSkillsStore.setState(useAgentSkillsStore.getInitialState(), true);
  jest.clearAllMocks();
});

it.each([
  { action: "stay", shouldNavigate: true },
  { action: "leave", shouldNavigate: false },
])("direct creation with an empty store: $action during reload", async ({ shouldNavigate }) => {
  jest.useFakeTimers();
  const saved = { id: "example", name: "Example" };
  let finishReload!: (response: Response) => void;
  const reload = new Promise<Response>((resolve) => { finishReload = resolve; });
  const requests = jest.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: saved }) })
    .mockReturnValueOnce(reload)
    .mockResolvedValue({ ok: true });
  global.fetch = requests;
  useAgentSkillsStore.setState({ isSeeded: true, favoritesLoaded: true });

  let unmount!: () => void;
  await act(async () => {
    ({ unmount } = render(<SkillWorkspacePage params={Promise.resolve({ id: "new" })} />));
  });
  const draft = screen.getByText("Fill draft");
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(draft);
  await act(async () => {
    fireEvent.click(screen.getAllByRole("button", { name: "Create skill" })[0]);
  });
  expect(fetch).toHaveBeenNthCalledWith(1, "/api/skills/configs", expect.objectContaining({ method: "POST" }));
  expect(fetch).toHaveBeenNthCalledWith(2, "/api/skills/configs");
  expect(useAgentSkillsStore.getState()).toMatchObject({ configs: [], isLoading: true });
  expect(draft).toBeInTheDocument();
  expect(mockPush).not.toHaveBeenCalled();
  if (!shouldNavigate) unmount();

  await act(async () => {
    finishReload({ ok: true, json: async () => [saved] } as Response);
  });
  expect(useAgentSkillsStore.getState()).toMatchObject({ configs: [saved], isLoading: false });
  act(() => { jest.advanceTimersByTime(1200); });
  const creates = requests.mock.calls.filter(
    ([url, options]) => url === "/api/skills/configs" && options?.method === "POST",
  );
  expect(creates).toHaveLength(1);
  if (shouldNavigate) {
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith("/skills/workspace/example?tab=scan");
  } else {
    expect(mockPush).not.toHaveBeenCalled();
  }
});
