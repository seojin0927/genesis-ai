export type DialogType = "alert" | "confirm";

export interface DialogOptions {
  title?: string;
  message: string;
  type: DialogType;
  resolve: (value: boolean) => void;
}

type DialogListener = (dialog: DialogOptions | null) => void;

class DialogServiceClass {
  private listener: DialogListener | null = null;

  subscribe(listener: DialogListener) {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }

  show(options: Omit<DialogOptions, "resolve">): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.listener) {
        this.listener({ ...options, resolve });
      } else {
        // Fallback to browser defaults if no listener is subscribed
        if (options.type === "confirm") {
          resolve(window.confirm(options.message));
        } else {
          window.alert(options.message);
          resolve(true);
        }
      }
    });
  }

  alert(message: string, title: string = "알림"): Promise<boolean> {
    return this.show({ type: "alert", message, title });
  }

  confirm(message: string, title: string = "확인"): Promise<boolean> {
    return this.show({ type: "confirm", message, title });
  }
}

export const DialogService = new DialogServiceClass();
