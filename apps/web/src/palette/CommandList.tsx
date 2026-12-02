// The commands of the palette, in their groups, each with the shortcut that does the same thing.
import { Command } from 'cmdk';
import { Kbd } from '../design/components/Kbd.tsx';
import { useT } from '../design/locale.tsx';
import { COMMAND_GROUPS, type PaletteCommand } from './commands.ts';

export function CommandList({
  commands,
  onRun,
}: {
  commands: readonly PaletteCommand[];
  onRun: (command: PaletteCommand) => void;
}) {
  const t = useT();
  return COMMAND_GROUPS.map((group) => {
    const inGroup = commands.filter((command) => command.group === group);
    if (inGroup.length === 0) return null;
    return (
      <Command.Group key={group} heading={t(`palette.group.${group}`)}>
        {inGroup.map((command) => (
          <Command.Item
            key={command.id}
            value={`command:${command.id}`}
            className="palette-command"
            onSelect={() => onRun(command)}
          >
            <span className="palette-command__label">{t(command.labelKey, command.labelVars)}</span>
            {command.shortcut ? <Kbd keys={command.shortcut} /> : null}
          </Command.Item>
        ))}
      </Command.Group>
    );
  });
}
