import type { ReactNode } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";

jest.mock("recharts", () => ({
  CartesianGrid: () => null,
  Line: ({ dataKey }: { dataKey: string }) => (
    <div data-series={dataKey} data-testid="feedback-series" />
  ),
  LineChart: ({
    children,
    data,
    onClick,
  }: {
    children: ReactNode;
    data: Array<{ positiveAverage: number; negativeAverage: number }>;
    onClick?: (state: { activeTooltipIndex?: number }) => void;
  }) => (
    <div
      data-testid="feedback-chart-surface"
      data-averages={JSON.stringify(data.map(({ positiveAverage, negativeAverage }) => [positiveAverage, negativeAverage]))}
      onClick={() => onClick?.({ activeTooltipIndex: 1 })}
    >
      {children}
    </div>
  ),
  ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null,
}));

import {
  FeedbackTrendChart,
  FeedbackTrendTooltip,
} from "../FeedbackTrendChart";

describe("FeedbackTrendChart", () => {
  const data = [
    { date: "2026-07-20", label: "Jul 20", positive: 8, negative: 3 },
    { date: "2026-07-21", label: "Jul 21", positive: 4, negative: 2 },
  ];

  it("summarizes both series and their net difference", () => {
    render(<FeedbackTrendChart data={data} />);

    expect(screen.getByTestId("feedback-positive-total")).toHaveTextContent("12");
    expect(screen.getByTestId("feedback-negative-total")).toHaveTextContent("5");
    expect(screen.getByTestId("feedback-net-total")).toHaveTextContent("+7");
    expect(screen.getByLabelText("Positive versus negative feedback over time")).toBeInTheDocument();
    expect(screen.getAllByTestId("feedback-series").map((series) => series.dataset.series)).toEqual([
      "positiveAverage",
      "negativeAverage",
      "positive",
      "negative",
    ]);
  });

  it("adds a trailing seven-point average for each rating, including zero counts", () => {
    const points = Array.from({ length: 8 }, (_, index) => ({
      date: `2026-07-2${index}`,
      label: `Jul 2${index}`,
      positive: index,
      negative: 7 - index,
    }));
    render(<FeedbackTrendChart data={points} />);

    expect(screen.getByText("7-point moving averages")).toBeInTheDocument();
    const averages = JSON.parse(screen.getByTestId("feedback-chart-surface").dataset.averages!);
    expect(averages).toEqual([[0, 7], [0.5, 6.5], [1, 6], [1.5, 5.5], [2, 5], [2.5, 4.5], [3, 4], [4, 3]]);
  });

  it("shows a useful per-day comparison in the tooltip", () => {
    render(
      <FeedbackTrendTooltip
        active
        interactive
        label="Jul 20"
        point={{ date: "2026-07-20", label: "Jul 20", positive: 8, negative: 3 }}
      />,
    );

    const tooltip = screen.getByRole("tooltip");
    expect(within(tooltip).getByText("Jul 20")).toBeInTheDocument();
    expect(within(tooltip).getByText("8")).toBeInTheDocument();
    expect(within(tooltip).getByText("3")).toBeInTheDocument();
    expect(within(tooltip).getByText("11")).toBeInTheDocument();
    expect(within(tooltip).getByText("+5")).toBeInTheDocument();
    expect(within(tooltip).getByText("73%")).toBeInTheDocument();
    expect(within(tooltip).getByText("Click to view feedback for this date")).toBeInTheDocument();
  });

  it("uses a neutral rate when a day has no feedback", () => {
    render(
      <FeedbackTrendTooltip
        active
        label="Jul 22"
        point={{ date: "2026-07-22", label: "Jul 22", positive: 0, negative: 0 }}
      />,
    );

    expect(screen.getByText("—")).toBeInTheDocument();
    expect(screen.getAllByText("0")).toHaveLength(4);
  });

  it("handles an empty series", () => {
    render(<FeedbackTrendChart data={[]} />);

    expect(screen.getByText("No data available")).toBeInTheDocument();
  });

  it("opens the selected feedback date when the chart is clicked", () => {
    const onPointClick = jest.fn();
    render(<FeedbackTrendChart data={data} onPointClick={onPointClick} />);

    fireEvent.click(screen.getByTestId("feedback-chart-surface"));

    expect(onPointClick).toHaveBeenCalledWith(data[1]);
    expect(screen.getByTitle("Click a point to view feedback for that date")).toHaveClass(
      "cursor-pointer",
    );
  });
});
