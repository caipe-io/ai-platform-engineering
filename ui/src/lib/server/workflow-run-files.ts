import { GridFSBucket } from "mongodb";

import { connectToDatabase } from "@/lib/mongodb";

/** Delete only the filesystem namespace of a workflow run loaded from MongoDB. */
export async function deleteWorkflowRunFiles(run: { _id: string; workflow_config_id: string }): Promise<void> {
  const { db } = await connectToDatabase();
  const bucket = new GridFSBucket(db, { bucketName: process.env.GRIDFS_BUCKET_NAME || "agent_files" });
  const files = bucket.find({
    "metadata.namespace": { $eq: [run.workflow_config_id, run._id, "filesystem"] },
  });
  for await (const file of files) {
    await bucket.delete(file._id);
  }
}
