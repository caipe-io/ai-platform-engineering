/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react";
import { DatasourceReloadStatus } from "../DatasourceReloadStatus";
import type { IngestionJob } from "../Models";

it("uses the scheduler timestamp for eligibility and the latest successful completion for history", () => {
  const lastUpdated = 1_700_000_000;
  const runs = [
    { job_id: "failed", status: "failed", completed_at: lastUpdated + 20 },
    { job_id: "partial", status: "completed_with_errors", completed_at: lastUpdated + 10 },
    { job_id: "successful", status: "completed", completed_at: lastUpdated - 50 },
    { job_id: "older", status: "completed", completed_at: lastUpdated - 100 },
  ] satisfies Pick<IngestionJob, "job_id" | "status" | "completed_at">[];
  const jobs: IngestionJob[] = runs.map((job) => ({
    message: "",
    total: 1,
    progress_counter: 1,
    failed_counter: 0,
    created_at: lastUpdated - 200,
    ...job,
  }));

  render(
    <DatasourceReloadStatus reloadInterval={30} lastUpdated={lastUpdated} jobs={jobs} loadingJobs={false} />,
  );

  expect(screen.getByText("Every 1 min")).toBeInTheDocument();
  expect(screen.getByText("Next eligible run").nextElementSibling?.querySelector("time"))
    .toHaveAttribute("datetime", new Date((lastUpdated + 60) * 1000).toISOString());
  expect(screen.getByText("Last successful run").nextElementSibling?.querySelector("time"))
    .toHaveAttribute("datetime", new Date((lastUpdated - 50) * 1000).toISOString());
});

it("shows deployment-managed schedules as read only without predicting the next run", () => {
  render(
    <DatasourceReloadStatus
      deploymentManaged
      reloadInterval={3600}
      lastUpdated={1_700_000_000}
      jobs={[]}
      loadingJobs={false}
    />,
  );

  expect(screen.getByText("Every 1 h")).toBeVisible();
  expect(screen.getByText("Deployment managed · Read only")).toBeVisible();
  expect(screen.getByText("Managed by ingestor")).toBeVisible();
});
