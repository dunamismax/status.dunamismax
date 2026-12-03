// The sites and apps the overview presents, each tied to the collector target
// IDs that provide its evidence. Pure data: components and view helpers may
// import it. tests/core.test.ts checks every ID against the collector inventory,
// so a renamed or removed target cannot silently drop out of this view.

export interface Property {
  /** Stable slug, used for page anchors. */
  id: string;
  name: string;
  url: string | null;
  summary: string;
  /** The check whose history and state headline the property. */
  primary: string;
  /** Other service checks that belong to it: endpoints, units, certificates, jobs. */
  checks: string[];
  /** Project (repository) IDs from the snapshot's projects list. */
  projects: string[];
}

const cert = (host: string) => 'certificate-' + host;
const job = (id: string) => [id, id + '-timer'];

export const properties: Property[] = [
  { id: 'dunamismax-com', name: 'dunamismax.com', url: 'https://dunamismax.com', summary: 'Personal site, portfolio and writing',
    primary: 'dunamismax-com', checks: [cert('dunamismax.com'), cert('www.dunamismax.com'), 'dunamismax', ...job('dunamismax-backup')], projects: ['dunamismax-com'] },
  { id: 'rivermind-poker', name: 'RiverMind Poker', url: 'https://rivermindpoker.com', summary: 'No-limit poker tables in the browser',
    primary: 'rivermindpoker-com', checks: ['rivermindpoker-api', cert('rivermindpoker.com'), cert('www.rivermindpoker.com'), 'rivermind-poker-web', 'rivermind-poker-voice'], projects: ['rivermind-poker'] },
  { id: 'hollerkey', name: 'HollerKey', url: 'https://hollerkey.com', summary: 'Push-to-talk voice rooms',
    primary: 'hollerkey-com', checks: [cert('hollerkey.com'), cert('www.hollerkey.com'), 'hollerkey-web', 'hollerkey-voice'], projects: ['hollerkey'] },
  { id: 'feltprep', name: 'FeltPrep', url: 'https://feltprep.com', summary: 'Postflop GTO poker solver and study workbench',
    primary: 'feltprep-com', checks: [cert('feltprep.com'), cert('www.feltprep.com'), 'feltprep-api'], projects: ['feltprep'] },
  { id: 'fileferry', name: 'FileFerry', url: 'https://fileferry.app', summary: 'Zero-knowledge encrypted ephemeral file transfer',
    primary: 'fileferry-app', checks: [cert('fileferry.app'), cert('www.fileferry.app'), 'fileferry-web'], projects: ['fileferry'] },
  { id: 'cfromthegroundup', name: 'C From The Ground Up', url: 'https://cfromthegroundup.com', summary: 'Free 38-lesson C course, with analytics',
    primary: 'cfromthegroundup-com', checks: ['cfromthegroundup-analytics', cert('cfromthegroundup.com'), cert('www.cfromthegroundup.com'), 'cfromthegroundup', 'umami', ...job('cfromthegroundup-backup')], projects: ['c-from-the-ground-up'] },
  { id: 'daybyword', name: 'Day by Word', url: 'https://daybyword.com', summary: 'Bible reading plans and progress',
    primary: 'daybyword-com', checks: [cert('daybyword.com'), cert('www.daybyword.com'), 'daybyword-web', ...job('daybyword-backup'), ...job('daybyword-restore-check')], projects: ['daybyword'] },
  { id: 'vincentsawyer-org', name: 'vincentsawyer.org', url: 'https://vincentsawyer.org', summary: 'Sermons and Bible teaching',
    primary: 'vincentsawyer-org', checks: [cert('vincentsawyer.org'), cert('www.vincentsawyer.org'), 'vincentsawyer-web', ...job('vincentsawyer-backup'), ...job('media-backup'), ...job('media-backup-verify')], projects: ['vincentsawyer-org'] },
  { id: 'graceandfootnotes', name: 'Grace and Footnotes', url: 'https://graceandfootnotes.com', summary: 'Christian faith and honest questions',
    primary: 'graceandfootnotes-com', checks: [cert('graceandfootnotes.com'), cert('www.graceandfootnotes.com'), 'graceandfootnotes', ...job('graceandfootnotes-backup')], projects: ['graceandfootnotes-com'] },
  { id: 'xrayservice', name: 'XrayService', url: 'https://xrayservice.net', summary: 'Remote support portal, installer and email assets',
    primary: 'xrayservice-net', checks: ['xrayservice-installer', 'xrayservice-data', cert('xrayservice.net'), cert('www.xrayservice.net'), cert('data.xrayservice.net'), 'xrayservice-web'], projects: ['xrayservice'] },
  { id: 'imagingservices', name: 'Imaging Services', url: 'https://demo.xrayservice.net', summary: 'Digital x-ray sales and service site (demo)',
    primary: 'imagingservices-demo', checks: [cert('demo.xrayservice.net'), 'imagingservices'], projects: ['imagingservices'] },
  { id: 'fieldcadence', name: 'Field Cadence', url: 'https://fieldcadence.app', summary: 'Field service software for x-ray and imaging dealers',
    primary: 'fieldcadence-app', checks: [cert('fieldcadence.app'), cert('www.fieldcadence.app'), 'fieldcadence'], projects: ['fieldcadence'] },
  { id: 'status', name: 'Dunamis Status', url: 'https://status.dunamismax.com', summary: 'This status page',
    primary: 'status-dunamismax-com', checks: [cert('status.dunamismax.com'), 'status-dunamismax-web', 'status-dunamismax-collector', 'collector-run', ...job('status-dunamismax-backup')], projects: ['status-dunamismax'] },
  { id: 'mtg-card-bot', name: 'MTG card bot', url: null, summary: 'Discord bot for Magic: The Gathering card lookups',
    primary: 'mtg-card-bot', checks: [], projects: ['mtg-card-bot'] },
  { id: 'rustdesk', name: 'RustDesk', url: null, summary: 'Remote desktop rendezvous and relay',
    primary: 'rustdesk-tcp-21116', checks: ['rustdesk-tcp-21115', 'rustdesk-tcp-21117', ...job('rustdesk-backup'), ...job('rustdesk-preconfig-build')], projects: [] }
];
