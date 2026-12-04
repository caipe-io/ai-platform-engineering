import { buildTemplateContext, renderPrompt, type StepContext } from "../workflow-templating";

const completedStep: StepContext = {
  output: "First output",
  display_text: "First step",
  agent_id: "example",
  status: "completed",
  index: 0,
  error: null,
  filesWritten: ["example.txt", "report.txt"],
};

describe("workflow prompt rendering", () => {
  it("substitutes workflow context and step fields", () => {
    const context = buildTemplateContext([completedStep], "Run context");

    expect(renderPrompt(
      "{{ previous_output }}: {{ user_context }} ({{ steps[0].index }}), {{steps[0].filesWritten}}",
      context,
    )).toBe("First output: Run context (0), example.txt,report.txt");
  });

  it("preserves literal prompts and inserts empty text for missing values", () => {
    const context = buildTemplateContext([]);

    expect(renderPrompt("Review {example}.", context)).toBe("Review {example}.");
    expect(renderPrompt("{{ previous_output }}{{ steps[ 0 ].output }}{{ user_context }}", context)).toBe("");
  });

  it("treats inserted values as text and omits template comments", () => {
    const context = buildTemplateContext([completedStep], "{{ previous_output }}");

    expect(renderPrompt("{# internal note #}{{ user_context }} → {{ steps[0].output }}", context))
      .toBe("{{ previous_output }} → First output");
  });

  it.each([
    "{{ previous_output | upper }}",
    "{{- previous_output -}}",
    "{{ helper() }}",
    "{{ steps[0].unknown }}",
    "{% if previous_output %}Review{% endif %}",
    "{{ user_context",
  ])("rejects unsupported template syntax", (prompt) => {
    expect(() => renderPrompt(prompt, buildTemplateContext([completedStep]))).toThrow();
  });
});
