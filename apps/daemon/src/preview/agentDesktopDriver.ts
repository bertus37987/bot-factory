/**
 * Opt-in OS desktop automation driver.
 * Strictly gated OFF unless `BOT_FACTORY_ENABLE_DESKTOP_DRIVER === "1"`.
 */
export class AgentDesktopDriver {
  public isEnabled(): boolean {
    return process.env.BOT_FACTORY_ENABLE_DESKTOP_DRIVER === "1";
  }

  private assertEnabled(): void {
    if (!this.isEnabled()) {
      throw new Error("desktop_driver_disabled: set BOT_FACTORY_ENABLE_DESKTOP_DRIVER=1 to enable");
    }
  }

  public async captureDesktopScreen(): Promise<{ width: number; height: number; dataUrl: string }> {
    this.assertEnabled();
    throw new Error("desktop_driver_not_implemented_on_host");
  }

  public async dispatchDesktopAction(_action: { kind: string; x?: number; y?: number; text?: string }): Promise<void> {
    this.assertEnabled();
    throw new Error("desktop_driver_not_implemented_on_host");
  }
}
