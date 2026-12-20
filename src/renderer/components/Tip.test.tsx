import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { OverlayOwnerActiveContext } from "@/context/OverlayOwnerActiveContext";
import Tip from "./Tip";

describe("Tip", () => {
  it("dismisses on click even when the action stops bubbling, without moving focus", async () => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(<Tip label="预览"><button onClick={(event) => { event.stopPropagation(); action(); }}>trigger</button></Tip>);
    const trigger = screen.getByRole("button", { name: "trigger" });
    await user.hover(trigger);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    await user.click(trigger);
    expect(action).toHaveBeenCalledOnce();
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await user.unhover(trigger);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await user.hover(trigger);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
  });

  it.each(["{Enter}", " "])("dismisses keyboard activation %s and reopens on fresh focus", async (key) => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(<><Tip label="预览"><button onClick={action}>trigger</button></Tip><button>next</button></>);
    await user.tab();
    const trigger = screen.getByRole("button", { name: "trigger" });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    await user.keyboard(key);
    expect(action).toHaveBeenCalledOnce();
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await user.tab();
    await user.tab({ shift: true });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
  });

  it("does not leave a portal behind when activation hides a still-mounted surface", async () => {
    const user = userEvent.setup();
    function Surface() {
      const [hidden, setHidden] = useState(false);
      return <><div hidden={hidden}><Tip label="关闭"><button onClick={() => setHidden(true)}>close</button></Tip></div><button onClick={() => setHidden(false)}>restore</button></>;
    }
    render(<Surface />);
    await user.click(screen.getByRole("button", { name: "close" }));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "restore" }));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("does not resurrect the hint when the same trigger closes its popover", async () => {
    const user = userEvent.setup();
    function Menu() {
      const [open, setOpen] = useState(false);
      return <Tip label="更多" disabled={open}><button aria-expanded={open} onClick={() => setOpen(value => !value)}>menu</button></Tip>;
    }
    render(<Menu />);
    const trigger = screen.getByRole("button", { name: "menu" });
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("forgets both hover and focus when disabled, including events during dismissal", () => {
    const view = (open: boolean) => (
      <Tip label="菜单" disabled={open}><button>trigger</button></Tip>
    );
    const { rerender } = render(view(false));
    const trigger = screen.getByRole("button");
    fireEvent.mouseEnter(trigger.parentElement!);
    fireEvent.focus(trigger);
    rerender(view(true));
    fireEvent.mouseLeave(trigger.parentElement!);
    fireEvent.blur(trigger);
    fireEvent.mouseEnter(trigger.parentElement!);
    fireEvent.focus(trigger);
    rerender(view(false));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.mouseLeave(trigger.parentElement!);
    fireEvent.mouseEnter(trigger.parentElement!);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    rerender(view(true));
    rerender(view(false));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("ignores focus returned in the same event that re-enables a shortcut-opened trigger", async () => {
    const user = userEvent.setup();
    function Surface() {
      const [open, setOpen] = useState(true);
      const trigger = useRef<HTMLButtonElement>(null);
      return <>
        <Tip label="搜索" disabled={open}><button ref={trigger}>trigger</button></Tip>
        {open && <button onClick={() => {
          setOpen(false);
          trigger.current?.focus();
        }}>close</button>}
      </>;
    }
    render(<Surface />);
    await user.click(screen.getByRole("button", { name: "close" }));
    expect(screen.getByRole("button", { name: "trigger" })).toHaveFocus();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("ignores WebKit re-entering an uncovered trigger under a stationary cursor", () => {
    const view = (open: boolean) => (
      <Tip label="搜索" disabled={open}><button>trigger</button></Tip>
    );
    const { rerender } = render(view(false));
    const trigger = screen.getByRole("button");
    const anchor = trigger.parentElement!;
    const point = { clientX: 21, clientY: 12 };
    fireEvent.mouseEnter(anchor, point);
    fireEvent.pointerDown(trigger, point);
    fireEvent.click(trigger, point);
    rerender(view(true));
    fireEvent.mouseLeave(anchor, point);
    fireEvent.focus(trigger);
    rerender(view(false));
    fireEvent.mouseEnter(anchor, point);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.mouseLeave(anchor, { clientX: 80, clientY: 20 });
    fireEvent.mouseEnter(anchor, point);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
  });

  it("discards the hint when the tab hosting its trigger becomes inactive", () => {
    const view = (active: boolean) => (
      <OverlayOwnerActiveContext.Provider value={active}>
        <Tip label="更多"><button>trigger</button></Tip>
      </OverlayOwnerActiveContext.Provider>
    );
    const { rerender } = render(view(true));
    fireEvent.mouseEnter(screen.getByRole("button").parentElement!);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    rerender(view(false));
    rerender(view(true));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("does not treat focus returned after a modal unmounts as a keyboard visit", async () => {
    const user = userEvent.setup();
    render(<><Tip label="打开"><button>trigger</button></Tip><button>close</button></>);
    const trigger = screen.getByRole("button", { name: "trigger" });
    const close = screen.getByRole("button", { name: "close" });
    await user.click(trigger);
    await user.click(close);
    act(() => trigger.focus({ preventScroll: true }));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    await user.tab();
    await user.tab({ shift: true });
    expect(trigger).toHaveFocus();
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
  });

  it("portals an immediate theme-owned tooltip above clipped surfaces", () => {
    render(
      <Tip label="任务" position="right">
        <button type="button">trigger</button>
      </Tip>,
    );

    const trigger = screen.getByRole("button", { name: "trigger" });
    expect(screen.queryByRole("tooltip", { name: "任务" })).not.toBeInTheDocument();

    fireEvent.mouseEnter(trigger.parentElement!);

    const tooltip = screen.getByRole("tooltip", { name: "任务" });
    expect(tooltip).toHaveClass(
      "bg-[var(--button-dark-bg)]/90",
      "text-[var(--button-dark-text)]",
    );
    expect(tooltip).not.toHaveClass("delay-500", "transition-opacity");
    expect(trigger.parentElement).not.toContainElement(tooltip);
    expect(tooltip.parentElement).toHaveStyle({ zIndex: "280" });
  });

  it("suppresses its label while the trigger owns an open popover", () => {
    render(
      <Tip label="更多" disabled>
        <button type="button">trigger</button>
      </Tip>,
    );

    fireEvent.mouseEnter(screen.getByRole("button", { name: "trigger" }).parentElement!);

    expect(
      screen.queryByRole("tooltip", { name: "更多" }),
    ).not.toBeInTheDocument();
  });

  it("stays visible while either hover or focus remains active", () => {
    render(
      <Tip label="组合状态">
        <button type="button">trigger</button>
      </Tip>,
    );

    const trigger = screen.getByRole("button", { name: "trigger" });
    const wrapper = trigger.parentElement!;

    fireEvent.focus(trigger);
    fireEvent.mouseEnter(wrapper);
    fireEvent.mouseLeave(wrapper);
    expect(screen.getByRole("tooltip", { name: "组合状态" })).toBeInTheDocument();

    fireEvent.blur(trigger);
    expect(screen.queryByRole("tooltip", { name: "组合状态" })).not.toBeInTheDocument();

    fireEvent.mouseEnter(wrapper);
    fireEvent.focus(trigger);
    fireEvent.blur(trigger);
    expect(screen.getByRole("tooltip", { name: "组合状态" })).toBeInTheDocument();

    fireEvent.mouseLeave(wrapper);
    expect(screen.queryByRole("tooltip", { name: "组合状态" })).not.toBeInTheDocument();
  });
});
