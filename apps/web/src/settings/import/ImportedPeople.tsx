import { useEffect, useState } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { useT } from '../../design/locale.tsx';
import { navigate } from '../../navigation.ts';
import { type AdminMember, adminApi } from '../admin-api.ts';
import { inviteAddress } from '../invite-link.ts';

/**
 * The people the import brought in who have not signed in yet, each with an Invite button. It opens the invite form of the
 * members page with their address and the public teams of the import filled in; the invite itself, and who may send it, is the
 * members page's business as ever. A private team is never filled in: its members are added by their own invite or by the team.
 */
export function ImportedPeople({
  workspaceId,
  publicTeamKeys,
}: {
  workspaceId: string;
  publicTeamKeys: readonly string[];
}) {
  const t = useT();
  const [people, setPeople] = useState<AdminMember[] | null>(null);
  useEffect(() => {
    let alive = true;
    adminApi.members(workspaceId).then(
      (answer) => alive && setPeople(answer.members.filter((member) => member.imported)),
      () => alive && setPeople([]),
    );
    return () => {
      alive = false;
    };
  }, [workspaceId]);

  if (people === null) return null;
  return (
    <section className="settings-section" data-testid="import-invites">
      <h3 className="settings-section__title">{t('import.invite.title')}</h3>
      {people.length === 0 ? (
        <p className="settings-note">{t('import.invite.none')}</p>
      ) : (
        <>
          <p className="settings-note">{t('import.invite.body')}</p>
          <ul className="invite-list">
            {people.map((person) => (
              <li key={person.id} className="invite-list__row">
                <span className="invite-list__email">
                  <strong>{person.name}</strong> <span className="table__mono">{person.email}</span>
                </span>
                <Button
                  size="sm"
                  aria-label={t('import.invite.for', { name: person.name })}
                  onClick={() => navigate(inviteAddress(person.email, publicTeamKeys))}
                >
                  {t('import.invite.button')}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
