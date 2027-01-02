import { fireEvent, render, screen, within } from "@testing-library/react";
import { cloneElement, type ReactElement } from "react";

import type { PrometheusMetric } from "@/hooks/use-prometheus";

import { AgentHealthTable, TimeseriesChart } from "../PrometheusCharts";

const mockTooltip = jest.fn();
const mockUsePrometheusQuery = jest.fn();
const mockGetLabeledValues = jest.fn((): Array<{ label: string; value: number }> => []);

jest.mock("@/hooks/use-prometheus", () => ({
  usePrometheusQuery: (...args: unknown[]) => mockUsePrometheusQuery(...args),
  getScalarValue: jest.fn(),
  getLabeledValues: (...args: unknown[]) => mockGetLabeledValues(...args),
}));

// JSDOM has no chart layout. Supply measured dimensions and capture the
// tooltip renderer so the test can pass a hover payload to the chart.
jest.mock("recharts", () => ({
  ...jest.requireActual("recharts"),
  ResponsiveContainer: ({ children }: { children: ReactElement<{ width: number; height: number }> }) =>
    cloneElement(children, { width: 600, height: 250 }),
  Tooltip: (props: unknown) => mockTooltip(props),
}));

function makeSeriesMetric(name: string, values: number[]): PrometheusMetric {
  return {
    metric: { agent_name: name },
    values: values.map((v, i) => [1000 + i * 60, String(v)]),
  };
}

describe("TimeseriesChart", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetLabeledValues.mockReturnValue([]);
  });

  it("caps the legend to five series and expands the remaining labels on click", () => {
    // 7 series with clearly distinct max values, ranked series-a (100) down to series-g (40)
    const data: PrometheusMetric[] = [
      makeSeriesMetric("series-a", [100]),
      makeSeriesMetric("series-b", [90]),
      makeSeriesMetric("series-c", [80]),
      makeSeriesMetric("series-d", [70]),
      makeSeriesMetric("series-e", [60]),
      makeSeriesMetric("series-f", [50]),
      makeSeriesMetric("series-g", [40]),
    ];

    mockUsePrometheusQuery.mockReturnValue({
      data,
      loading: false,
      error: null,
      configured: true,
    });

    render(<TimeseriesChart title="Test chart" query="up" />);

    // Top 5 by max value appear in the legend
    expect(screen.getByText("series-a")).toBeInTheDocument();
    expect(screen.getByText("series-b")).toBeInTheDocument();
    expect(screen.getByText("series-c")).toBeInTheDocument();
    expect(screen.getByText("series-d")).toBeInTheDocument();
    expect(screen.getByText("series-e")).toBeInTheDocument();

    // The 2 lowest-max series are not shown in the legend
    expect(screen.queryByText("series-f")).not.toBeInTheDocument();
    expect(screen.queryByText("series-g")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(screen.getByText("series-f")).toBeInTheDocument();
    expect(screen.getByText("series-g")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.queryByText("series-f")).not.toBeInTheDocument();
  });

  it("shows no +N more indicator when there are 5 or fewer series", () => {
    const data: PrometheusMetric[] = [
      makeSeriesMetric("series-a", [100]),
      makeSeriesMetric("series-b", [90]),
      makeSeriesMetric("series-c", [80]),
      makeSeriesMetric("series-d", [70]),
    ];

    mockUsePrometheusQuery.mockReturnValue({
      data,
      loading: false,
      error: null,
      configured: true,
    });

    render(<TimeseriesChart title="Test chart" query="up" />);

    expect(screen.getByText("series-a")).toBeInTheDocument();
    expect(screen.getByText("series-b")).toBeInTheDocument();
    expect(screen.getByText("series-c")).toBeInTheDocument();
    expect(screen.getByText("series-d")).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: /Show \d+ more/ })).not.toBeInTheDocument();
  });

  it("ranks tooltip values and shows the remaining count only when truncated", () => {
    const payload = [80, 100, 40, 90, 60].map(value => ({
      name: "series-" + value, value, color: "blue",
    }));
    const data = payload.map(({ name, value }) => makeSeriesMetric(name, [value]));
    render(<TimeseriesChart title="Test chart" state={{ data, loading: false, error: null, configured: true }} />);
    const { content } = mockTooltip.mock.calls[0][0];
    const tooltip = render(content({ active: true, payload }));
    const tip = within(tooltip.container);
    const names = () => tip.getAllByText(/^series-/).map(node => node.textContent);
    expect(names()).toEqual(["series-100", "series-90", "series-80"]);
    expect(tip.getByText("+2 more")).toBeInTheDocument();

    tooltip.rerender(content({ active: true, payload: payload.slice(0, 2) }));
    expect(names()).toEqual(["series-100", "series-80"]);
    expect(tip.queryByText(/more/)).not.toBeInTheDocument();
  });

  it("keeps existing chart data visible with a loading overlay during refresh", () => {
    const data = [makeSeriesMetric("primary", [1, 2])];

    render(
      <TimeseriesChart
        title="Refreshing chart"
        state={{ data, loading: true, error: null, configured: true }}
      />,
    );

    expect(screen.getByText("primary")).toBeInTheDocument();
    expect(screen.getByLabelText("Loading metric")).toBeInTheDocument();
    expect(screen.getByText("Refreshing chart").closest(".relative")).toHaveAttribute("aria-busy", "true");
  });

  it("shows an explicit empty state after a successful query with no observations", () => {
    render(
      <TimeseriesChart
        title="Empty chart"
        state={{ data: [], loading: false, error: null, configured: true }}
      />,
    );

    expect(screen.getByText("No observations in this range")).toBeInTheDocument();
  });

  it("does not turn NaN histogram points into misleading zeroes", () => {
    render(
      <TimeseriesChart
        title="Empty histogram"
        state={{
          configured: true,
          data: [{ metric: { agent_name: "primary" }, values: [[1000, "NaN"]] }],
          error: null,
          loading: false,
        }}
      />,
    );

    expect(screen.getByText("No observations in this range")).toBeInTheDocument();
    expect(screen.queryByText("primary")).not.toBeInTheDocument();
  });
});

describe("AgentHealthTable", () => {
  it("paginates agent comparisons ten rows at a time and accepts a page number", () => {
    const metrics = Array.from({ length: 25 }, (_, index) => ({
      metric: { agent_name: `agent-${String(index + 1).padStart(2, "0")}` },
      value: [1000, String(25 - index)] as [number, string],
    }));
    mockGetLabeledValues.mockImplementation((data: unknown, labelKey: unknown) => (
      (data as PrometheusMetric[] | null ?? []).map((metric) => ({
        label: metric.metric[String(labelKey)] || "unknown",
        value: Number(metric.value?.[1] ?? 0),
      })).sort((left, right) => right.value - left.value)
    ));
    const state = { configured: true, data: metrics, error: null, loading: false };

    render(
      <AgentHealthTable
        title="Agent comparison"
        volumeState={state}
        reliabilityState={state}
        latencyState={state}
      />,
    );

    expect(screen.getByText("agent-01")).toBeInTheDocument();
    expect(screen.queryByText("agent-11")).not.toBeInTheDocument();
    expect(screen.getByText("Showing 1–10 of 25")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Next agent health page" }));
    expect(screen.getByText("agent-11")).toBeInTheDocument();
    expect(screen.getByText("agent-20")).toBeInTheDocument();
    expect(screen.queryByText("agent-01")).not.toBeInTheDocument();
    expect(screen.getByText("Showing 11–20 of 25")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("spinbutton", { name: "Go to agent health page" }), {
      target: { value: "3" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));

    expect(screen.getByText("agent-21")).toBeInTheDocument();
    expect(screen.getByText("agent-25")).toBeInTheDocument();
    expect(screen.queryByText("agent-11")).not.toBeInTheDocument();
    expect(screen.getByText("Showing 21–25 of 25")).toBeInTheDocument();
  });
});
