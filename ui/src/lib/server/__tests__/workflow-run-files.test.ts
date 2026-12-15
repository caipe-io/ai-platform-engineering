/** @jest-environment node */

import { GridFSBucket, ObjectId } from "mongodb";

import { connectToDatabase } from "@/lib/mongodb";
import { deleteWorkflowRunFiles } from "@/lib/server/workflow-run-files";

jest.mock("mongodb", () => ({
  ...jest.requireActual("mongodb"),
  GridFSBucket: jest.fn(),
}));
jest.mock("@/lib/mongodb", () => ({ connectToDatabase: jest.fn() }));

const run = { _id: "example-run", workflow_config_id: "example-workflow" };
const fileId = new ObjectId();
const find = jest.fn();
const remove = jest.fn();
const db = {} as Awaited<ReturnType<typeof connectToDatabase>>["db"];

beforeEach(() => {
  jest.clearAllMocks();
  find.mockReturnValue([{ _id: fileId }]);
  remove.mockResolvedValue(undefined);
  jest.mocked(connectToDatabase).mockResolvedValue({
    db,
  } as Awaited<ReturnType<typeof connectToDatabase>>);
  jest.mocked(GridFSBucket).mockReturnValue({ find, delete: remove } as unknown as GridFSBucket);
});

it("deletes artifacts only for the saved run namespace", async () => {
  await deleteWorkflowRunFiles(run);

  expect(find).toHaveBeenCalledWith({
    "metadata.namespace": { $eq: ["example-workflow", "example-run", "filesystem"] },
  });
  expect(remove).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith(fileId);
});

it("surfaces a storage error so the run remains available for cleanup retry", async () => {
  remove.mockRejectedValueOnce(new Error("GridFS unavailable"));

  await expect(deleteWorkflowRunFiles(run)).rejects.toThrow("GridFS unavailable");
});
