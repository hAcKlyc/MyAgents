import project from './images/project.png';
import robot from './images/robot.png';
import cat from './images/cat.png';
import fox from './images/fox.png';
import owl from './images/owl.png';
import whale from './images/whale.png';
import octopus from './images/octopus.png';
import penguin from './images/penguin.png';
import bee from './images/bee.png';
import paw from './images/paw.png';
import ghost from './images/ghost.png';
import leaf from './images/leaf.png';
import flame from './images/flame.png';
import moon from './images/moon.png';
import sun from './images/sun.png';
import planet from './images/planet.png';
import mountain from './images/mountain.png';
import wave from './images/wave.png';
import mushroom from './images/mushroom.png';
import cactus from './images/cactus.png';
import snowflake from './images/snowflake.png';
import coffee from './images/coffee.png';
import avocado from './images/avocado.png';
import donut from './images/donut.png';
import boba from './images/boba.png';
import compass from './images/compass.png';
import rocket from './images/rocket.png';
import kite from './images/kite.png';
import plane from './images/plane.png';
import telescope from './images/telescope.png';
import wand from './images/wand.png';
import hourglass from './images/hourglass.png';
import lantern from './images/lantern.png';
import dice from './images/dice.png';
import key from './images/key.png';
import globe from './images/globe.png';
import camera from './images/camera.png';
import book from './images/book.png';
import briefcase from './images/briefcase.png';
import target from './images/target.png';
import code from './images/code.png';
import chart from './images/chart.png';
import feather from './images/feather.png';
import music from './images/music.png';
import palette from './images/palette.png';
import gamepad from './images/gamepad.png';
import sparkle from './images/sparkle.png';
import lightning from './images/lightning.png';
import heart from './images/heart.png';
import crown from './images/crown.png';
import gem from './images/gem.png';
import atom from './images/atom.png';
import brain from './images/brain.png';
import companionStar from './images/companion-star.png';
import companionBean from './images/companion-bean.png';
import companionArch from './images/companion-arch.png';
import companionCloud from './images/companion-cloud.png';
import companionSoftSquare from './images/companion-soft-square.png';
import companionCrescent from './images/companion-crescent.png';
import companionTriangle from './images/companion-triangle.png';
import companionWave from './images/companion-wave.png';
import companionDroplet from './images/companion-droplet.png';

/** Local Agent portraits in picker order. Persisted configuration stores these IDs. */
export const WORKSPACE_ICONS = {
    project,
    robot,
    cat,
    fox,
    owl,
    whale,
    octopus,
    penguin,
    bee,
    paw,
    ghost,
    leaf,
    flame,
    moon,
    sun,
    planet,
    mountain,
    wave,
    mushroom,
    cactus,
    snowflake,
    coffee,
    avocado,
    donut,
    boba,
    compass,
    rocket,
    kite,
    plane,
    telescope,
    wand,
    hourglass,
    lantern,
    dice,
    key,
    globe,
    camera,
    book,
    briefcase,
    target,
    code,
    chart,
    feather,
    music,
    palette,
    gamepad,
    sparkle,
    lightning,
    heart,
    crown,
    gem,
    atom,
    brain,
    'companion-star': companionStar,
    'companion-bean': companionBean,
    'companion-arch': companionArch,
    'companion-cloud': companionCloud,
    'companion-soft-square': companionSoftSquare,
    'companion-crescent': companionCrescent,
    'companion-triangle': companionTriangle,
    'companion-wave': companionWave,
    'companion-droplet': companionDroplet,
} as const;
export type WorkspaceIconId = keyof typeof WORKSPACE_ICONS;

/**
 * Default icon for workspaces without a custom icon — e.g. ones added from a
 * local folder. Template-created agents carry their template's icon instead
 * (Mino: lightning).
 */
export const DEFAULT_WORKSPACE_ICON: WorkspaceIconId = 'project';

/**
 * IDs written by the previous (Phosphor) icon set. Saved configs keep these
 * strings, so they resolve at render time instead of being rewritten on disk.
 */
export const LEGACY_WORKSPACE_ICON_IDS: Readonly<Record<string, WorkspaceIconId>> = {
    cpu: 'robot',
    detective: 'owl',
    dog: 'paw',
    bird: 'feather',
    butterfly: 'bee',
    fish: 'whale',
    'paw-print': 'paw',
    bug: 'code',
    'bug-beetle': 'bee',
    'moon-stars': 'moon',
    star: 'sparkle',
    cloud: 'wave',
    rainbow: 'palette',
    meteor: 'rocket',
    lightbulb: 'wand',
    'music-note': 'music',
    guitar: 'music',
    headphones: 'music',
    'flower-lotus': 'leaf',
    plant: 'cactus',
    tree: 'mountain',
    mountains: 'mountain',
    fire: 'flame',
    umbrella: 'kite',
    diamond: 'gem',
    trophy: 'crown',
    gift: 'lantern',
    balloon: 'kite',
    alien: 'planet',
    'game-controller': 'gamepad',
    'puzzle-piece': 'dice',
    'folder-open': DEFAULT_WORKSPACE_ICON,
    cube: DEFAULT_WORKSPACE_ICON,
};

function isWorkspaceIconId(id: string): id is WorkspaceIconId {
    return Object.prototype.hasOwnProperty.call(WORKSPACE_ICONS, id);
}

/**
 * Resolve a stored icon value to a current identity ID. Returns undefined for
 * values that are not icon IDs (legacy emoji), which callers render as text.
 */
export function resolveWorkspaceIconId(icon: string | undefined | null): WorkspaceIconId | undefined {
    if (!icon) return DEFAULT_WORKSPACE_ICON;
    if (isWorkspaceIconId(icon)) return icon;
    return Object.prototype.hasOwnProperty.call(LEGACY_WORKSPACE_ICON_IDS, icon)
        ? LEGACY_WORKSPACE_ICON_IDS[icon]
        : undefined;
}

/** All selectable icon IDs in picker order (one ungrouped grid). */
export const ALL_WORKSPACE_ICON_IDS = Object.keys(WORKSPACE_ICONS) as WorkspaceIconId[];
