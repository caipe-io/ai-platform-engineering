import { fireEvent, render, screen } from "@testing-library/react";

import { ResourceFollowButton } from "../ResourceFollowButton";

it("shows an icon-only toggle with a stable accessible name and a distinct on state", () => {
  const change = jest.fn();
  const follows = { ids: new Set<string>(), pending: new Set<string>(), failedToLoad: false, change };
  const view = render(<ResourceFollowButton follows={follows} id="example" name="Example workflow" />);
  const button = screen.getByRole("button", { name: "Notifications for Example workflow" });

  expect(button).toHaveAttribute("aria-pressed", "false");
  expect(button.textContent).toBe("");
  expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  const offIcon = button.querySelector("svg")?.innerHTML;
  fireEvent.click(button);
  expect(change).toHaveBeenLastCalledWith("example", true);

  view.rerender(
    <ResourceFollowButton follows={{ ...follows, ids: new Set(["example"]) }} id="example" name="Example workflow" />,
  );
  expect(button).toHaveAttribute("aria-pressed", "true");
  expect(button.querySelector("svg")?.innerHTML).not.toBe(offIcon);
  fireEvent.click(button);
  expect(change).toHaveBeenLastCalledWith("example", false);
});
