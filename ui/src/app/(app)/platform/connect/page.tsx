import { redirect } from "next/navigation";

import { CONNECT_SETTINGS_PATH } from "@/components/settings/settings-routes";

export default function PlatformConnectPage() {
  redirect(CONNECT_SETTINGS_PATH);
}
