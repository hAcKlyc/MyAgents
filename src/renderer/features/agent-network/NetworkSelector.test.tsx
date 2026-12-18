import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";
import type { NetworkRegistry } from "@/api/agentNetwork";
const calls = vi.hoisted(() => ({
  select: vi.fn(),
  join: vi.fn(),
  remove: vi.fn(),
  accept: vi.fn(),
}));
vi.mock("@/api/agentNetwork", async (original) => ({
  ...(await original<typeof import("@/api/agentNetwork")>()),
  selectNetworkConnection: calls.select,
  joinNetworkConnection: calls.join,
  removeNetworkConnection: calls.remove,
}));
vi.mock("./store", () => ({ acceptNetworkRegistry: calls.accept }));
import { NetworkSelector } from "./NetworkSelector";
const registry: NetworkRegistry = {
  selfhostEnabled: true,
  selected: "official",
  connections: ["official", "self-a", "self-b"].map((id) => ({
    id,
    name:
      id === "official" ? "MyAgents" : id === "self-a" ? "Team A" : "Team B",
    official: id === "official",
    url: null,
    removing: false,
    snapshot: {
      connectionId: id,
      state: "ready",
      principalId: id,
      networkId: id,
      error: null,
      revision: 1,
      authGeneration: 1,
    },
  })),
};
beforeEach(() => {
  vi.resetAllMocks();
  calls.select.mockResolvedValue({ ...registry, selected: "self-a" });
  calls.join.mockRejectedValue({ code: "ENROLLMENT_KEY_EXPIRED" });
});
it.each([
  ["zh-CN", "AgentNet 多设备组网", "MyAgents 官方网络"],
  ["en-US", "AgentNet Multi-Device Network", "MyAgents Official Network"],
])("separates the feature title from individual networks in %s", async (locale, title, official) => {
  const previous = i18n.language;
  await i18n.changeLanguage(locale);
  const view = render(<NetworkSelector registry={{ ...registry, selfhostEnabled: undefined }} />);
  try {
    expect(screen.getByRole("heading")).toHaveTextContent(title);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    view.rerender(<NetworkSelector registry={registry} />);
    expect(screen.getByRole("heading")).toHaveTextContent(official);
    fireEvent.click(screen.getByRole("button", { name: i18n.t("app:agentNetwork.chooseNetwork") }));
    expect(await screen.findByRole("menuitemradio", { checked: true })).toHaveTextContent(official);
    view.rerender(<NetworkSelector registry={{ ...registry, selected: "self-a" }} />);
    expect(screen.getByRole("heading")).toHaveTextContent("Team A");
  } finally {
    view.unmount();
    await i18n.changeLanguage(previous);
  }
});
it("disabling the gate unmounts an open join dialog and reopening starts clean", async () => {
  const view = render(<NetworkSelector registry={registry} />);
  fireEvent.click(screen.getByRole("button", {name: "选择网络"}));
  fireEvent.click(await screen.findByRole("menuitem", {name: "加入自部署网络"}));
  expect(screen.getByLabelText("设备 key")).toBeInTheDocument();
  view.rerender(<NetworkSelector registry={{...registry, selfhostEnabled: false}} />);
  expect(screen.queryByLabelText("设备 key")).not.toBeInTheDocument();
  view.rerender(<NetworkSelector registry={registry} />);
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(screen.queryByLabelText("设备 key")).not.toBeInTheDocument();
});
it("switches only the selected view and never removes or reenrolls another connection", async () => {
  render(<NetworkSelector registry={registry} />);
  fireEvent.click(screen.getByRole("button", { name: "选择网络" }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /Team A/ }));
  await waitFor(() => expect(calls.select).toHaveBeenCalledWith("self-a"));
  expect(calls.remove).not.toHaveBeenCalled();
  expect(calls.join).not.toHaveBeenCalled();
  expect(calls.accept).toHaveBeenCalledWith(
    expect.objectContaining({
      selected: "self-a",
      connections: registry.connections,
    }),
  );
});
it("retains the URL but clears enrollment material after a refused join", async () => {
  render(<NetworkSelector registry={registry} />);
  fireEvent.click(screen.getByRole("button", { name: "选择网络" }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "加入自部署网络" }),
  );
  const url = screen.getByLabelText("服务 URL");
  const key = screen.getByLabelText("设备 key");
  fireEvent.change(url, { target: { value: "https://hub.example.test" } });
  fireEvent.change(key, { target: { value: "ephemeral-test-key" } });
  fireEvent.click(screen.getByRole("button", { name: "加入网络" }));
  await screen.findByRole("alert");
  expect(url).toHaveValue("https://hub.example.test");
  expect(key).toHaveValue("");
  expect(calls.join).toHaveBeenCalledWith(
    "https://hub.example.test",
    "ephemeral-test-key",
  );
  expect(calls.accept).not.toHaveBeenCalled();
});
