import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readFileSync } from "fs";
import * as path from "path";
import { extensions, window } from "vscode";
import { AltimateCodeChatService } from "../../services/altimateCodeChatService";
import { NewDocsGenPanel } from "../../webview_provider/newDocsGenPanel";

type AnyMock = jest.Mock<any>;

describe("commands that open Altimate Code", () => {
  const pkg = JSON.parse(
    readFileSync(path.join(__dirname, "../../../package.json"), "utf8"),
  );

  it("name it in the context menu and the Command Palette", () => {
    const submenu: { command: string }[] =
      pkg.contributes.menus["dbtPowerUser.altimateCodeSubmenu"];
    const titles = pkg.contributes.commands
      .filter((c: { command: string }) =>
        submenu.some((item) => item.command === c.command),
      )
      .map((c: { title: string }) => c.title);

    expect(titles.length).toBeGreaterThan(3);
    expect(titles.filter((t: string) => !t.includes("Altimate Code"))).toEqual(
      [],
    );
  });
});

describe("AltimateCodeChatService.isInstalled", () => {
  const service = Object.create(
    AltimateCodeChatService.prototype,
  ) as AltimateCodeChatService;
  const withExtension = (extension: unknown) => {
    (extensions as any).getExtension = jest.fn(() => extension);
  };

  it("asks the chat extension, activating it first", async () => {
    const extension = {
      isActive: false,
      exports: undefined as unknown,
      activate: jest.fn(async () => {
        extension.exports = { chat: { isInstalled: async () => false } };
      }),
    };
    withExtension(extension);

    expect(await service.isInstalled()).toBe(false);
    expect(extension.activate).toHaveBeenCalledTimes(1);
  });

  it("is undefined when the extension is missing or too old to say", async () => {
    withExtension(undefined);
    expect(await service.isInstalled()).toBeUndefined();
    withExtension({ isActive: true, exports: { chat: {} } });
    expect(await service.isInstalled()).toBeUndefined();
  });
});

describe("a failed documentation generation", () => {
  const openChat: AnyMock = jest.fn(async () => true);
  const panel = Object.assign(Object.create(NewDocsGenPanel.prototype), {
    altimateCodeChatService: { openChat },
  }) as NewDocsGenPanel;
  const fail = () =>
    panel.handleCommand({
      command: "openAltimateCodeChatForDocReview",
      initialMessage: "Generation failed",
      title: "Docs",
    } as never);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("opens Altimate Code only when asked to", async () => {
    (window.showErrorMessage as AnyMock).mockResolvedValue(undefined);
    await fail();
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.any(String),
      "Fix with Altimate Code",
    );
    expect(openChat).not.toHaveBeenCalled();

    (window.showErrorMessage as AnyMock).mockResolvedValue(
      "Fix with Altimate Code",
    );
    await fail();
    expect(openChat).toHaveBeenCalledWith({
      initialMessage: "Generation failed",
      title: "Docs",
      beside: true,
    });
  });
});
