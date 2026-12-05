import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  Output,
  ViewChild
} from "@angular/core";
import { CommonModule } from "@angular/common";

/** One tab that would lose something, and what it is running. */
export interface Running {
  caption: string;
  command: string;
}

/**
 * The question asked before a tab with something running on it is closed.
 *
 * Only ever shown when there is something to lose. A terminal that asks
 * whether you meant it every time you close a shell at a prompt teaches you to
 * dismiss the question without reading it, which is the same as not asking -
 * so the check is on whether the kernel says a program owns the tab's input,
 * not on whether a tab is being closed.
 */
@Component({
  selector: "app-confirm-close",
  standalone: true,
  imports: [CommonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="about-backdrop" (click)="cancelled.emit()">
      <div
        class="about-dialog confirm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirmCloseTitle"
        (click)="$event.stopPropagation()"
      >
        <h2 id="confirmCloseTitle">{{ title }}</h2>

        <p class="lead">{{ lead }}</p>

        <ul class="running">
          <li *ngFor="let one of running">
            <span class="command">{{ one.command }}</span>
            <span class="where">in {{ one.caption }}</span>
          </li>
        </ul>

        <div class="buttons">
          <button #keep type="button" class="quiet" (click)="cancelled.emit()">
            Keep it open
          </button>
          <button type="button" class="loud" (click)="confirmed.emit()">{{ action }}</button>
        </div>
      </div>
    </div>
  `,
  styles: [
    `
      .about-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.35);
        backdrop-filter: blur(6px);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 3200;
        animation: aboutFadeIn 0.2s ease;
      }

      @keyframes aboutFadeIn {
        from {
          opacity: 0;
        }
      }

      .about-dialog {
        position: relative;
        width: min(420px, calc(100% - 32px));
        padding: 24px;
        border-radius: 16px;
        background: linear-gradient(135deg, rgba(6, 42, 68, 0.95), rgba(12, 73, 108, 0.9));
        border: 1px solid rgba(255, 255, 255, 0.15);
        box-shadow: 0 18px 50px rgba(0, 0, 0, 0.4);
        color: #fff;
        font-family: "Inter", system-ui, sans-serif;
      }

      h2 {
        margin: 0 0 10px;
        font-size: 1.1rem;
      }

      .lead {
        margin: 0 0 14px;
        font-size: 0.88rem;
        line-height: 1.45;
        opacity: 0.85;
      }

      .running {
        margin: 0 0 20px;
        padding: 0;
        list-style: none;
        display: flex;
        flex-direction: column;
        gap: 6px;
        /* Long enough for the handful worth reading, scrolling past that:
           twenty tabs running something is a list, not a sentence. */
        max-height: 190px;
        overflow-y: auto;
      }

      .running li {
        display: flex;
        align-items: baseline;
        gap: 8px;
        padding: 6px 10px;
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.07);
        font-size: 0.85rem;
      }

      .command {
        font-family: "SF Mono", Menlo, monospace;
        color: #ffd6c9;
      }

      .where {
        opacity: 0.6;
      }

      .buttons {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
      }

      button {
        padding: 7px 14px;
        border-radius: 9px;
        font: inherit;
        font-size: 0.85rem;
        cursor: pointer;
        border: 1px solid rgba(255, 255, 255, 0.2);
      }

      .quiet {
        background: rgba(255, 255, 255, 0.08);
        color: inherit;
      }

      .loud {
        background: #c0483c;
        border-color: #c0483c;
        color: #fff;
      }
    `
  ]
})
export class ConfirmCloseComponent implements AfterViewInit {
  @Input() title = "Something is still running";
  @Input() lead = "";
  @Input() action = "Close anyway";
  @Input() running: Running[] = [];
  @Output() readonly confirmed = new EventEmitter<void>();
  @Output() readonly cancelled = new EventEmitter<void>();

  @ViewChild("keep") private keep?: ElementRef<HTMLButtonElement>;

  /**
   * Take the keyboard off the terminal.
   *
   * A dialog drawn over a terminal is not modal to the keyboard: xterm keeps
   * focus, so every key pressed while the question is on screen would be
   * typed into the shell the question is about. Focusing the safe answer
   * fixes that and makes Return mean "no", which is the right default for a
   * question about ending something.
   */
  ngAfterViewInit(): void {
    this.keep?.nativeElement.focus();
  }
}
