import Phaser from 'phaser';
import {
  HEIGHT,
  MAX_BOMBS,
  MAX_LOOP,
  PLAYER_MAX_X,
  PLAYER_MAX_Y,
  PLAYER_MIN_X,
  PLAYER_MIN_Y,
  UI_FONT,
  WIDTH,
  parseDifficulty,
  presetFor,
} from '../GameConfig';
import type {
  BossLike,
  Difficulty,
  DifficultyPreset,
  EnemySpawnOpts,
  IGameWorld,
  ItemType,
  PlayerBulletSpawn,
  TargetRef,
} from '../GameConfig';
// Boss.ts (3단계) 계약:
// createBoss(scene: GameScene, world: IGameWorld, bossId: string): Boss
// class Boss: x/y/active, getHpRatio(): number, getDisplayName(): string,
//   takeDamage(dmg: number): void, update(dtMs: number): void, destroy(): void,
//   isDefeated: boolean, getHitRadius(): number, onDefeated 콜백은 GameScene이 폴링(isDefeated)로 처리
import { createBoss } from '../entities/Boss';
import { BOSS_DEFS } from '../data/bossPatterns';
import { Bullet } from '../entities/Bullet';
import { Enemy } from '../entities/Enemy';
import { Item } from '../items/Item';
import { Parallax } from '../backgrounds/Parallax';
import { STAGES, getStageBossId } from '../data/stages';
import { EnemySpawner } from '../systems/EnemySpawner';
import { Player } from '../entities/Player';
import { InputSystem } from '../systems/InputSystem';
import { ScoreSystem } from '../systems/ScoreSystem';
import { AudioSystem } from '../systems/AudioSystem';
import type { MusicIntensity } from '../systems/AudioSystem';
import { SaveSystem } from '../systems/SaveSystem';
import { AutoDodge, assistMask, assistNames } from '../systems/Assist';
import type { DodgeThreat } from '../systems/Assist';
import { Effects } from '../effects/Effects';
import { clampCharIndex, getCharacter } from '../data/characters';
import { BOSS_TALK } from '../data/bossTalk';
import { BossTalkPanel } from '../effects/BossTalkPanel';
import { Hud } from '../effects/Hud';

export interface GameSceneData {
  stageIndex?: number;
  score?: number;
  lives?: number;
  bombs?: number;
  power?: number;
  charIndex?: number;
  difficulty?: Difficulty;
  maxCombo?: number;
  /** 주차(1 또는 2). 2주차는 presetFor로 더 어려워지고 스토리 컷신을 건너뛴다. */
  loop?: number;
  /** 지금까지 쓴 컨티뉴 횟수(점수 끝자리에 남는다) */
  continues?: number;
}

type BossPhase = 'none' | 'warning' | 'talk' | 'active' | 'dying' | 'done';
/** 컨티뉴 카운트다운 (초) */
const CONTINUE_SECONDS = 10;
/** 금화 연출은 이 개수까지만 그린다(점수는 탄 전부 계산) */
const MAX_COIN_FX = 90;

/**
 * 탄의 그리기 순서. 적탄은 폭발·점수 글자 같은 연출보다 위(컷인·HUD 아래)에 두어 연출에 가려지지 않게 하고,
 * 집중 시 보이는 판정 표시는 적탄보다도 위에 둔다(Player의 HITBOX_DEPTH).
 */
const PLAYER_BULLET_DEPTH = 200;
const ENEMY_BULLET_DEPTH = 650;

const MAX_PLAYER_BULLETS = 240;
const MAX_ENEMY_BULLETS = 700;
const MAX_ENEMIES = 80;
const MAX_ITEMS = 48;
const FONT = UI_FONT;
const RESPAWN_X = 200;
const RESPAWN_Y = 360;
/** 물리 한 번에 진행하는 최대 시간(ms). 이보다 긴 프레임은 나눠 진행해 빠른 탄이 판정을 건너뛰지 않게 한다. */
const PHYSICS_MAX_STEP_MS = 1000 / 60;
/**
 * 기체와 몸이 닿은 적이 받는 초당 피해(무적 중 들이받기). 겹침 판정은 물리 진행마다 일어나므로 진행 시간에 비례해 준다
 * (판정 한 번마다 고정 피해면 144Hz 화면에서 2.4배가 된다). 240 = 예전 60Hz 고정 물리의 프레임당 4.
 */
const CONTACT_DPS = 240;
/** 자동 회피가 적 몸체를 피할 때 판정에 더하는 여유(px). 적은 패턴 함수가 직접 옮겨 속도를 모르므로 넉넉히 둔다. */
const DODGE_ENEMY_PAD = 10;
const DODGE_BOUNDS = { minX: PLAYER_MIN_X, maxX: PLAYER_MAX_X, minY: PLAYER_MIN_Y, maxY: PLAYER_MAX_Y };

/**
 * 게임플레이 씬 (키 'Game'). IGameWorld를 구조적으로 구현한다.
 * init(data)로 스테이지 상태 이월 {stageIndex, score, lives, bombs, power,
 * charIndex, difficulty, maxCombo}를 받는다.
 */
export class GameScene extends Phaser.Scene implements IGameWorld {
  audio!: AudioSystem;
  fx!: Effects;

  private player!: Player;
  private inputSys!: InputSystem;
  private scoreSys!: ScoreSystem;
  private save!: SaveSystem;
  private parallax!: Parallax;
  private spawner!: EnemySpawner;

  private stageIndex = 0;
  private difficulty: Difficulty = 'NORMAL';
  private loop = 1;
  private continues = 0;
  /** 컨티뉴 화면(목숨 0 뒤): 남은 시간(ms), 표시 요소 */
  private continueLeft = 0;
  private continueLayer: Phaser.GameObjects.Container | null = null;
  private continueCount: Phaser.GameObjects.Text | null = null;
  private carriedMaxCombo = 0;
  private initPower = 0;

  private playerBullets: Bullet[] = [];
  private enemyBullets: Bullet[] = [];
  private enemies: Enemy[] = [];
  private items: Item[] = [];
  private playerBulletGroup!: Phaser.Physics.Arcade.Group;
  private enemyBulletGroup!: Phaser.Physics.Arcade.Group;
  private enemyGroup!: Phaser.Physics.Arcade.Group;
  private itemGroup!: Phaser.Physics.Arcade.Group;

  private boss: BossLike | null = null;
  private bossState: BossPhase = 'none';
  private bossId = '';
  private talk: BossTalkPanel | null = null;

  private noMiss = true;
  private stageKills = 0;
  private paused = false;
  /** 게임 시간 배속(1 = 보통). 히트스톱·필살기 컷인 슬로모션이 낮춘다. */
  private timeFactor = 1;
  /** 배속이 원래대로 돌아오기까지 남은 실제 시간(ms, 일시정지 중에는 줄지 않음) */
  private slowLeftMs = 0;
  /** 지금 진행 중인 물리 한 번의 게임 시간(ms). 겹침 콜백이 시간에 비례하는 피해를 줄 때 쓴다. */
  private physicsStepMs = 0;
  private pauseLayer: Phaser.GameObjects.Container | null = null;
  private clearShown = false;
  private clearReadyAt = 0;
  private advanced = false;
  private gameOverPending = false;
  private keyTitle: Phaser.Input.Keyboard.Key | null = null;

  private hud!: Hud;
  private dodge = new AutoDodge();
  private readonly dodgeThreats: DodgeThreat[] = [];

  constructor() {
    // Arcade 기본값(60Hz 고정 간격)은 144Hz 화면에서 탄이 두세 프레임 멈췄다 한 번에 뛰어 끊겨 보인다.
    // 물리는 update()가 화면 프레임마다 직접 진행한다(stepPhysics).
    super({ key: 'Game', physics: { arcade: { fixedStep: false, customUpdate: true } } });
  }

  init(data: GameSceneData): void {
    const raw = data ?? {};
    this.stageIndex = Math.max(0, Math.min(STAGES.length - 1, Math.floor(raw.stageIndex ?? 0)));
    this.difficulty = parseDifficulty(raw.difficulty);
    this.loop = raw.loop === MAX_LOOP ? MAX_LOOP : 1;
    this.continues = Math.max(0, Math.floor(raw.continues ?? 0));
    this.carriedMaxCombo = Math.max(0, Math.floor(raw.maxCombo ?? 0));
    this.initPower = Math.max(0, Math.min(3, Math.floor(raw.power ?? 0)));
    // lives/bombs는 create()에서 프리셋 기본값과 합친다
    this.registry.set('carryScore', Math.max(0, Math.floor(raw.score ?? 0)));
    this.registry.set('carryLives', raw.lives === undefined ? -1 : Math.max(0, Math.floor(raw.lives)));
    this.registry.set('carryBombs', raw.bombs === undefined ? -1 : Math.max(0, Math.floor(raw.bombs)));
    this.registry.set('carryChar', clampCharIndex(raw.charIndex));
  }

  create(): void {
    const stage = STAGES[this.stageIndex];
    // 장면 객체는 재시작 때 재사용되므로 배속 상태를 매번 초기화한다.
    this.slowLeftMs = 0;
    this.applyTimeFactor(1);
    this.save = new SaveSystem();
    this.scoreSys = new ScoreSystem(this.save);
    this.scoreSys.addRaw(this.registry.get('carryScore') as number);
    this.scoreSys.setContinueMark(this.continues);
    this.fx = new Effects(this);
    this.audio = new AudioSystem();
    this.audio.setMasterVolume(this.save.settings.masterVol);
    this.audio.setSfxVolume(this.save.settings.sfxVol);
    this.audio.setMusicVolume(this.save.settings.musicVol);
    this.audio.resume();
    try {
      this.input.once('pointerdown', () => this.audio.resume());
      this.input.keyboard?.once('keydown', () => this.audio.resume());
    } catch {
      // 무시
    }

    this.noMiss = true;
    this.stageKills = 0;
    this.boss = null;
    this.bossState = 'none';
    this.talk = null;
    this.continueLeft = 0;
    this.continueLayer = null;
    this.continueCount = null;
    this.clearShown = false;
    this.advanced = false;
    this.gameOverPending = false;
    this.paused = false;
    this.playerBullets = [];
    this.enemyBullets = [];
    this.enemies = [];
    this.items = [];

    // -- 풀 그룹 --
    this.playerBulletGroup = this.physics.add.group();
    this.enemyBulletGroup = this.physics.add.group();
    this.enemyGroup = this.physics.add.group();
    this.itemGroup = this.physics.add.group();

    // -- 배경/스포너 --
    this.parallax = new Parallax(this, stage.theme);
    this.spawner = new EnemySpawner(this, this, stage);

    // -- 플레이어 --
    const preset = this.getPreset();
    const carryLives = this.registry.get('carryLives') as number;
    const carryBombs = this.registry.get('carryBombs') as number;
    const charIndex = this.registry.get('carryChar') as number;
    this.player = new Player(
      this,
      this,
      charIndex,
      carryLives < 0 ? preset.lives : Math.max(1, carryLives),
      carryBombs < 0 ? preset.startBombs : Math.min(MAX_BOMBS, Math.max(0, carryBombs)),
    );
    this.player.sprite.setPosition(RESPAWN_X, RESPAWN_Y);
    for (let i = 0; i < this.initPower; i += 1) this.player.addPower(1);
    this.player.setOnHit((lostPower, x, y) => this.onPlayerHit(lostPower, x, y));
    this.player.setOnDeath(() => this.onPlayerDeath());
    const assist = this.save.assist;
    this.player.setAssist(assist);
    this.dodge = new AutoDodge();
    // 이번 판의 어시스트를 랭킹 등록(RankingScene)이 기록에 싣는다. 설정은 판 도중에 바뀌지 않는다.
    this.registry.set('runAssist', assistMask(assist));

    // -- 입력 (자동 공격이 켜져 있으면 터치 공격 버튼은 차지용이다) --
    this.inputSys = new InputSystem(this);
    this.inputSys.setupTouchUI(this, assist.shot ? '차지' : '공격');
    this.keyTitle = this.input.keyboard?.addKey(Phaser.Input.Keyboard.KeyCodes.X) ?? null;

    // -- HUD (보스 체력바 포함, 보스바는 숨김 상태로 준비) --
    this.hud = new Hud(this, getCharacter(charIndex).color, assistNames(assist));
    this.refreshHud();

    // -- 충돌 --
    // NOTE: Phaser 3.60+의 그룹 충돌은 내부 처리 순서에 따라 콜백 인자 순서가
    // 뒤바뀔 수 있으므로, instanceof로 실제 타입을 판별한다(고정 순서 가정 금지).
    this.physics.add.overlap(this.playerBulletGroup, this.enemyGroup, (a, b) => {
      const bullet = a instanceof Bullet ? a : b instanceof Bullet ? b : null;
      const enemy = a instanceof Enemy ? a : b instanceof Enemy ? b : null;
      if (bullet && enemy) this.onPlayerBulletHitEnemy(bullet, enemy);
    });
    this.physics.add.overlap(this.enemyBulletGroup, this.player.sprite, (a, b) => {
      const bullet = a instanceof Bullet ? a : b instanceof Bullet ? b : null;
      if (!bullet || !bullet.active) return;
      bullet.kill();
      this.hitPlayer();
    });
    this.physics.add.overlap(this.enemyGroup, this.player.sprite, (a, b) => {
      const enemy = a instanceof Enemy ? a : b instanceof Enemy ? b : null;
      if (!enemy || !enemy.active) return;
      enemy.takeDamage((CONTACT_DPS * this.physicsStepMs) / 1000, this.player.x);
      this.hitPlayer();
    });
    this.physics.add.overlap(this.itemGroup, this.player.sprite, (a, b) => {
      const item = a instanceof Item ? a : b instanceof Item ? b : null;
      if (!item || !item.active || !this.player.isAlive()) return;
      item.collect(this, this.player);
    });

    // -- 일시정지 오버레이 --
    this.buildPauseLayer();

    // -- 스테이지 타이틀 카드 (켜진 어시스트를 함께 알린다) --
    this.showTitleCard(stage.nameEng, stage.nameKor, assistNames(assist));

    // -- BGM --
    this.audio.startMusic(stage.music);

    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      try {
        this.audio.stopMusic();
      } catch {
        // 무시
      }
      this.scoreSys.checkAndSaveHiScore();
    });
  }

  update(_time: number, delta: number): void {
    const dt = Math.min(100, Math.max(1, delta));
    this.stepPhysics(dt * this.timeFactor);
    // 게임패드 엣지 검출을 위해 매 프레임 반드시 호출
    this.inputSys.update();

    if (this.inputSys.muteJustPressed) {
      this.audio.toggleMute();
    }

    if (this.inputSys.pauseJustPressed) {
      if (!this.gameOverPending && !this.clearShown) this.setPaused(!this.paused);
    }
    if (this.paused) {
      if (this.keyTitle && Phaser.Input.Keyboard.JustDown(this.keyTitle)) {
        this.setPaused(false);
        this.audio.stopMusic();
        this.scene.start('Title');
      } else if (this.inputSys.attackJustPressed || this.inputSys.bombJustPressed) {
        this.setPaused(false);
      }
      return;
    }

    this.audio.setMusicIntensity(this.musicIntensity());

    const debug = this.inputSys.consumeDebug();
    if (debug.box) this.toggleDebugDraw();
    if (debug.invincible) {
      this.player.godMode = !this.player.godMode;
      this.fx.floatingText(this.player.x, this.player.y - 40, this.player.godMode ? 'GOD MODE ON' : 'GOD MODE OFF', '#8fd3ff', 18);
    }
    if (debug.boss) {
      const id = getStageBossId(STAGES[this.stageIndex]) ?? 'boss_iron';
      this.startBoss(id);
    }
    if (debug.next) this.advanceStage();

    if (this.slowLeftMs > 0) {
      this.slowLeftMs -= dt;
      if (this.slowLeftMs <= 0) this.applyTimeFactor(1);
    }
    // 이 아래 게임 진행은 배속이 적용된 시간으로 돈다(물리는 stepPhysics, 타이머는 applyTimeFactor가 맞춘다).
    const wdt = dt * this.timeFactor;

    // 클리어 패널: 4초 자동 진행 + 공격키 스킵. 기체는 움직이기만 한다(필살기를 쓰면 하나를 버리고 컷인이 패널을 가린다).
    if (this.clearShown) {
      this.player.update(dt, this.inputSys, false);
      this.parallax.update(dt);
      this.scoreSys.update(dt);
      this.refreshHud();
      if (_time >= this.clearReadyAt && this.inputSys.attackJustPressed) this.advanceStage();
      return;
    }
    if (this.continueLayer) {
      this.parallax.update(dt);
      this.updateContinue(dt);
      return;
    }
    if (this.gameOverPending) {
      this.parallax.update(dt);
      return;
    }
    // 보스전 직전 대화: 전투를 멈추고 대화창만 진행한다(보스 등장 트윈은 계속 재생).
    if (this.bossState === 'talk') {
      this.parallax.update(dt);
      this.talk?.update(dt, this.inputSys.attackJustPressed, this.inputSys.bombJustPressed);
      this.refreshHud();
      return;
    }

    this.player.update(wdt, this.inputSys);
    this.spawner.update(wdt);
    this.parallax.update(wdt);
    for (const e of this.enemies) {
      if (e.active) e.update(wdt);
    }
    for (const item of this.items) {
      if (item.active) item.update(wdt, this.player.x, this.player.y);
    }
    const boss = this.boss;
    if (boss && this.bossState === 'active') {
      try {
        boss.update(wdt);
      } catch {
        // 보스 내부 오류가 게임 루프를 멈추지 않게
      }
      this.collidePlayerBulletsWithBoss(boss);
      this.hud.updateBoss(boss.getHpRatio(), boss.getDisplayName());
      if (boss.isDefeated) this.onBossDefeated();
    }
    this.scoreSys.update(wdt);
    this.refreshHud();
  }

  /**
   * 지금 상황의 음악 강도(AudioSystem이 다음 마디부터 적용): 도중 1, 보스전 2, 보스 마지막 페이즈 3,
   * 마지막 목숨이면 한 단계 더(EXTREME은 목숨 1이라 처음부터 한 단계 높다).
   */
  private musicIntensity(): MusicIntensity {
    let level = 1;
    if (this.bossState === 'warning' || this.bossState === 'talk' || this.bossState === 'active' || this.bossState === 'dying') {
      level = 2;
      const boss = this.boss;
      if (boss && this.bossState === 'active') {
        const marks = boss.getPhaseMarks();
        if (marks.length > 0 && boss.getHpRatio() <= Math.min(...marks)) level = 3;
      }
    }
    if (this.player.isAlive() && this.player.getLives() <= 1) level += 1;
    return Math.min(3, level) as MusicIntensity;
  }

  // -- IGameWorld 구현 --------------------------------------------------------

  spawnPlayerBullet(cfg: PlayerBulletSpawn): void {
    const b = this.allocBullet(this.playerBullets, this.playerBulletGroup, MAX_PLAYER_BULLETS, cfg.texture, PLAYER_BULLET_DEPTH);
    if (!b) return;
    b.fire(cfg.x, cfg.y, cfg.vx, cfg.vy, 'player', cfg.texture, {
      damage: cfg.damage,
      pierce: cfg.pierce ?? 0,
      distinct: cfg.distinct ?? false,
      clearsBullets: cfg.clearsBullets ?? false,
      homing: cfg.homing ?? false,
      homingTurn: cfg.homingTurn ?? 4,
      scale: cfg.scale,
      tint: cfg.tint,
      life: cfg.life,
      target: cfg.homing ? this.findTarget(cfg.x, cfg.y, 800) : null,
    });
  }

  spawnEnemyBullet(x: number, y: number, angle: number, speed: number, tex: string, tint: number, scale?: number, damage?: number): void {
    // 격추 뒤(게임 오버 대기·컨티뉴 화면)에는 쏘지 않는다. 보스 공격의 지연 호출(레이저·조각탄)이 그 사이에 탄을 만들면
    // 컨티뉴 화면 뒤로 탄이 날아다닌다.
    if (this.gameOverPending) return;
    const b = this.allocBullet(this.enemyBullets, this.enemyBulletGroup, MAX_ENEMY_BULLETS, tex, ENEMY_BULLET_DEPTH);
    if (!b) return;
    b.fire(x, y, Math.cos(angle) * speed, Math.sin(angle) * speed, 'enemy', tex, {
      damage: damage ?? 1,
      scale,
      tint,
    });
  }

  spawnItem(type: ItemType, x: number, y: number, scatter = false): void {
    for (const item of this.items) {
      if (!item.active) {
        item.spawn(type, x, y, scatter);
        return;
      }
    }
    if (this.items.length >= MAX_ITEMS) {
      // 풀이 다 찼으면 금화(점수)는 버리고, P·B·L(격추 때 흘린 파워·필살기, 목숨)은 가장 오래된 금화 자리를 빌려 낸다.
      // 그냥 버리면 흘린 것을 되찾을 기회가 말없이 사라진다.
      if (type === 'G') return;
      let oldest: Item | null = null;
      for (const item of this.items) {
        if (item.active && item.kind === 'G' && (!oldest || item.ageMs > oldest.ageMs)) oldest = item;
      }
      oldest?.spawn(type, x, y, scatter);
      return;
    }
    const item = new Item(this, this);
    this.items.push(item);
    this.itemGroup.add(item);
    item.spawn(type, x, y, scatter);
  }

  /**
   * 격추 때 가진 것을 흘린다(라이덴 IV식): 잃은 파워 단계만큼 P, 필살기는 시작 개수로 돌리고
   * 넘던 만큼 B. 흘린 아이템은 화면 안에서 튕기며 남아 있어 다시 주우면 회복된다(컨티뉴 뒤에도).
   */
  private dropOnMiss(lostPower: number, x: number, y: number): void {
    const start = this.getPreset().startBombs;
    const extra = Math.max(0, this.player.getBombs() - start);
    this.player.setBombs(start);
    for (let i = 0; i < lostPower; i += 1) this.spawnItem('P', x, y, true);
    for (let i = 0; i < extra; i += 1) this.spawnItem('B', x, y, true);
  }

  spawnEnemy(typeId: string, x: number, y: number, opts?: EnemySpawnOpts): void {
    for (const e of this.enemies) {
      if (!e.active) {
        e.spawn(typeId, x, y, opts);
        return;
      }
    }
    if (this.enemies.length >= MAX_ENEMIES) return;
    const e = new Enemy(this, this);
    this.enemies.push(e);
    this.enemyGroup.add(e);
    e.spawn(typeId, x, y, opts);
  }

  addScore(points: number): void {
    this.scoreSys.addScore(points);
  }

  registerKill(x: number, y: number, isBig: boolean): void {
    this.stageKills += 1;
    this.scoreSys.registerKill(x, y, isBig);
  }

  clearEnemyBullets(): void {
    let poofs = 0;
    for (const b of this.enemyBullets) {
      if (!b.active) continue;
      if (poofs < 40) {
        this.fx.bulletPoof(b.x, b.y);
        poofs += 1;
      }
      b.kill();
    }
  }

  clearEnemyBulletsNear(x: number, y: number, radius: number): void {
    const r2 = radius * radius;
    let poofs = 0;
    for (const b of this.enemyBullets) {
      if (!b.active) continue;
      const dx = b.x - x;
      const dy = b.y - y;
      if (dx * dx + dy * dy > r2) continue;
      if (poofs < 24) {
        this.fx.bulletPoof(b.x, b.y);
        poofs += 1;
      }
      b.kill();
    }
  }

  getDifficulty(): Difficulty {
    return this.difficulty;
  }

  getPreset(): DifficultyPreset {
    return presetFor(this.difficulty, this.loop);
  }

  isPlayerAlive(): boolean {
    return this.player.isAlive();
  }

  getPlayerPos(): { x: number; y: number } {
    return { x: this.player.x, y: this.player.y };
  }

  shake(intensity: number, dur: number): void {
    if (!this.save.settings.shake) return;
    this.fx.shake(intensity, dur);
  }

  hitStop(ms: number): void {
    this.slowMotion(0.05, Math.min(500, Math.max(16, ms)));
  }

  /**
   * 실제 시간 ms 동안 게임 시간을 factor배로 늦춘다. 겹치면 더 느린 쪽·더 긴 쪽을 따른다.
   * 트윈은 늦추지 않으므로 연출(컷인·폭발 이펙트)은 보통 속도로 재생된다.
   */
  slowMotion(factor: number, ms: number): void {
    const f = Math.min(1, Math.max(0.02, factor));
    this.slowLeftMs = Math.max(this.slowLeftMs, ms);
    this.applyTimeFactor(this.timeFactor < 1 ? Math.min(this.timeFactor, f) : f);
  }

  private applyTimeFactor(f: number): void {
    this.timeFactor = f;
    // 물리는 stepPhysics가 이 배속을 곱한 시간만큼 진행한다. Clock.timeScale은 작을수록 느리다.
    this.time.timeScale = f;
  }

  /**
   * 물리를 이번 프레임의 게임 시간(ms)만큼 진행한다. 위치 동기화는 씬의 POST_UPDATE(world.postUpdate)가 한다.
   * 1/60초보다 긴 프레임은 같은 길이로 나눠 여러 번 판정한다(Arcade 고정 간격 모드의 추가 step과 같은 방식).
   */
  private stepPhysics(ms: number): void {
    const world = this.physics.world;
    if (world.isPaused || ms <= 0) return;
    const n = Math.ceil(ms / PHYSICS_MAX_STEP_MS - 1e-6);
    const part = ms / n;
    this.physicsStepMs = part;
    world.update(this.time.now, part);
    for (let i = 1; i < n; i += 1) world.step(part / 1000);
  }

  findTarget(x: number, y: number, maxDist = 800): TargetRef | null {
    let best: TargetRef | null = null;
    let bestD2 = maxDist * maxDist;
    for (const e of this.enemies) {
      if (!e.active) continue;
      const dx = e.x - x;
      // 추적탄은 전방(우측) 위주. 뒤쪽은 100px까지만 허용.
      if (dx < -100) continue;
      const dy = e.y - y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        best = e as unknown as TargetRef;
      }
    }
    const boss = this.boss;
    if (boss && this.bossState === 'active' && !boss.isDefeated) {
      const dx = boss.x - x;
      const dy = boss.y - y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) best = boss;
    }
    return best;
  }

  steerAssist(want: { x: number; y: number }, speed: number, radius: number): { x: number; y: number } {
    const threats = this.dodgeThreats;
    threats.length = 0;
    for (const b of this.enemyBullets) {
      if (!b.active) continue;
      const body = b.body as Phaser.Physics.Arcade.Body | null;
      if (!body || !body.enable) continue;
      threats.push({ x: body.center.x, y: body.center.y, vx: body.velocity.x, vy: body.velocity.y, r: body.halfWidth });
    }
    for (const e of this.enemies) {
      if (!e.active) continue;
      const body = e.body as Phaser.Physics.Arcade.Body | null;
      if (!body || !body.enable) continue;
      // 몸체는 자기 속도(vx/vy: 돌진형의 돌진, 가장자리에서 날아 들어오는 중)로 내다본다. 평소 이동은 0이다.
      threats.push({ x: body.center.x, y: body.center.y, vx: e.vx, vy: e.vy, r: body.halfWidth + DODGE_ENEMY_PAD });
    }
    return this.dodge.steer(want, { x: this.player.x, y: this.player.y, r: radius, speed }, threats, DODGE_BOUNDS);
  }

  damageAllEnemies(damage: number): void {
    for (const e of this.enemies) {
      if (!e.active) continue;
      if (e.x < -40 || e.x > WIDTH + 40 || e.y < -40 || e.y > HEIGHT + 40) continue;
      e.takeDamage(damage);
    }
  }

  dealDamageInRadius(x: number, y: number, radius: number, damage: number): void {
    const r2 = radius * radius;
    for (const e of this.enemies) {
      if (!e.active) continue;
      const dx = e.x - x;
      const dy = e.y - y;
      if (dx * dx + dy * dy <= r2) e.takeDamage(damage, x);
    }
    const boss = this.boss;
    if (boss && this.bossState === 'active' && !boss.isDefeated) {
      const dx = boss.x - x;
      const dy = boss.y - y;
      const hitR = boss.getHitRadius() + radius;
      if (dx * dx + dy * dy <= hitR * hitR) boss.takeDamage(damage);
    }
  }

  startBoss(bossId: string): void {
    if (this.bossState !== 'none' || this.gameOverPending || this.clearShown) return;
    this.bossState = 'warning';
    this.bossId = bossId;
    this.spawner.setSuspended(true);
    this.setScrollSpeed(0);
    this.clearEnemyBullets();
    for (const e of this.enemies) {
      if (!e.active) continue;
      this.fx.explosion(e.x, e.y, 0.7, 0xffd75e);
      e.despawn();
    }
    this.audio.startMusic('boss');
    this.audio.playSfx('bossWarn');
    this.showWarning(() => {
      if (!this.scene.isActive()) return;
      try {
        this.boss = createBoss(this, this, bossId);
      } catch {
        this.boss = null;
      }
      if (!this.boss) {
        // 3단계 Boss 미구현 시 안전 복귀 (보스전 없이 웨이브 재개)
        this.bossState = 'none';
        this.spawner.setSuspended(false);
        this.setScrollSpeed(1);
        return;
      }
      const begin = (): void => {
        if (!this.boss || this.gameOverPending) return;
        this.talk = null;
        this.bossState = 'active';
        this.showBossName(this.boss.getDisplayName());
        this.hud.showBoss(this.boss.getDisplayName(), this.boss.getPhaseMarks());
        this.audio.playSfx('bossWarn');
      };
      const talk = BOSS_TALK[bossId];
      if (!talk) {
        begin();
        return;
      }
      // 텐가이식 보스전 직전 대사: 보스 → 천명사(캐릭터별) → 보스
      const pilot = getCharacter(this.player.getCharIndex());
      this.bossState = 'talk';
      this.talk = new BossTalkPanel(
        this,
        [
          { speaker: talk.name, text: talk.open, side: 'boss' },
          { speaker: pilot.nameKor, text: talk.reply[pilot.id], side: 'pilot' },
          { speaker: talk.name, text: talk.close, side: 'boss' },
        ],
        pilot.portrait,
        BOSS_DEFS[bossId]?.tex ?? 'fx_glow',
        begin,
      );
    });
  }

  /**
   * 화면의 적탄을 금화로 바꾼다. 금화는 잠깐 튀었다가 플레이어에게 빨려 들어가고,
   * 다 모이면 탄 수 × perBullet 점을 한 번에 더한다.
   */
  convertEnemyBulletsToCoins(perBullet: number): void {
    const live = this.enemyBullets.filter((b) => b.active);
    if (live.length === 0) return;
    const total = live.length * perBullet;
    let drawn = 0;
    for (const b of live) {
      const x = b.x;
      const y = b.y;
      b.kill();
      if (drawn >= MAX_COIN_FX) continue;
      const k = drawn;
      drawn += 1;
      const coin = this.add.image(x, y, 'item_g').setScale(0.55).setDepth(205);
      this.tweens.add({
        targets: coin,
        y: y - 18,
        duration: 220,
        ease: 'Cubic.easeOut',
        onComplete: () => {
          this.tweens.add({
            targets: coin,
            x: this.player.x,
            y: this.player.y,
            scale: 0.3,
            duration: 380,
            delay: k * 3,
            ease: 'Cubic.easeIn',
            onComplete: () => coin.destroy(),
          });
        },
      });
    }
    this.addScore(total);
    this.audio.playSfx('item');
    this.fx.floatingText(this.player.x, this.player.y - 46, `+${total}`, '#ffd75e', 22);
  }

  getBoss(): BossLike | null {
    return this.boss;
  }

  getActiveEnemyCount(typeId?: string): number {
    let n = 0;
    for (const e of this.enemies) {
      if (!e.active) continue;
      if (typeId !== undefined && e.typeId !== typeId) continue;
      n += 1;
    }
    return n;
  }

  setScrollSpeed(mult: number): void {
    if (this.parallax) this.parallax.setScrollSpeed(mult);
  }

  setDarkness(alpha: number): void {
    if (this.parallax) this.parallax.setDarkness(alpha);
  }

  // -- 충돌 처리 ---------------------------------------------------------------

  private onPlayerBulletHitEnemy(bullet: Bullet, enemy: Enemy): void {
    if (!bullet.active || !enemy.active) return;
    if (!bullet.registerHit(enemy.hitKey)) return;
    enemy.takeDamage(bullet.damage, bullet.x);
    if (bullet.clearsBullets) this.clearEnemyBulletsNear(bullet.x, bullet.y, 90);
    if (bullet.consumeHit()) bullet.kill();
  }

  private collidePlayerBulletsWithBoss(boss: BossLike): void {
    const r = boss.getHitRadius() + 8;
    const r2 = r * r;
    for (const b of this.playerBullets) {
      if (!b.active) continue;
      const dx = b.x - boss.x;
      const dy = b.y - boss.y;
      if (dx * dx + dy * dy > r2) continue;
      if (!b.registerHit(boss)) continue;
      boss.takeDamage(b.damage);
      if (b.clearsBullets) this.clearEnemyBulletsNear(b.x, b.y, 90);
      if (b.consumeHit()) b.kill();
      if (boss.isDefeated) return;
    }
  }

  private hitPlayer(): void {
    if (!this.player.isAlive() || this.player.isInvulnerable()) return;
    this.player.damagePlayer();
  }

  /** 피격 시(마지막 목숨 포함): 가진 것 흘리기 + 콤보 리셋 + 좌측 중앙 복귀 + 적탄 소거 */
  private onPlayerHit(lostPower: number, x: number, y: number): void {
    this.dropOnMiss(lostPower, x, y);
    this.scoreSys.onPlayerHit();
    this.noMiss = false;
    this.player.sprite.setPosition(RESPAWN_X, RESPAWN_Y);
    try {
      const body = this.player.sprite.body as Phaser.Physics.Arcade.Body | null;
      if (body) body.reset(RESPAWN_X, RESPAWN_Y);
    } catch {
      // 무시
    }
    this.clearEnemyBullets();
  }

  /** 목숨 0 → 1.5초 후 Result 씬 */
  /** 목숨 0 → (이어 하기가 되는 난이도면) 10초 컨티뉴 화면, 아니면 1.5초 후 Result */
  private onPlayerDeath(): void {
    if (this.gameOverPending) return;
    this.gameOverPending = true;
    this.noMiss = false;
    this.clearEnemyBullets();
    this.audio.stopMusic();
    this.scoreSys.checkAndSaveHiScore();
    this.time.delayedCall(1200, () => {
      if (!this.scene.isActive()) return;
      if (this.getPreset().stageRetry) this.showContinue();
      else this.goResult();
    });
  }

  private goResult(): void {
    this.scene.start('Result', {
      gameOver: true,
      score: this.scoreSys.currentScore,
      charIndex: this.player.getCharIndex(),
      difficulty: this.difficulty,
      stageIndex: this.stageIndex,
      stageStartScore: this.registry.get('carryScore') as number,
      power: this.player.getPower(),
      loop: this.loop,
      continues: this.continues,
    });
  }

  /** 텐가이식 컨티뉴: 10초 안에 공격키면 그 자리에서 이어 하고, 필살키·시간 초과면 게임 오버. */
  private showContinue(): void {
    const dim = this.add.rectangle(0, 0, WIDTH, HEIGHT, 0x05040f, 0.6).setOrigin(0);
    const title = this.add
      .text(WIDTH / 2, 250, 'CONTINUE?', { fontFamily: FONT, fontSize: '64px', color: '#ffd75e', fontStyle: 'bold', stroke: '#2a1404', strokeThickness: 8 })
      .setOrigin(0.5);
    const count = this.add
      .text(WIDTH / 2, 360, `${CONTINUE_SECONDS}`, { fontFamily: FONT, fontSize: '110px', color: '#ffffff', fontStyle: 'bold', stroke: '#05040f', strokeThickness: 10 })
      .setOrigin(0.5);
    const hint = this.add
      .text(WIDTH / 2, 470, 'Z · 클릭 이어 하기     X 포기', { fontFamily: FONT, fontSize: '22px', color: '#8fd3ff' })
      .setOrigin(0.5);
    const note = this.add
      .text(WIDTH / 2, 510, '이어 하면 점수는 0부터 다시 셉니다 (끝자리 = 이어 한 횟수)', { fontFamily: FONT, fontSize: '16px', color: '#8fa4b8' })
      .setOrigin(0.5);
    this.continueLayer = this.add.container(0, 0, [dim, title, count, hint, note]).setDepth(940).setScrollFactor(0);
    this.continueCount = count;
    this.continueLeft = CONTINUE_SECONDS * 1000;
    dim.setInteractive().on('pointerdown', () => this.doContinue());
    this.audio.playSfx('bossWarn');
  }

  private updateContinue(dt: number): void {
    if (this.inputSys.attackJustPressed) {
      this.doContinue();
      return;
    }
    const before = Math.ceil(this.continueLeft / 1000);
    // 필살키는 카운트를 1초씩 빨리 넘긴다(아케이드 관례), 0이 되면 게임 오버
    this.continueLeft -= this.inputSys.bombJustPressed ? 1000 : dt;
    const now = Math.max(0, Math.ceil(this.continueLeft / 1000));
    if (now !== before) {
      this.continueCount?.setText(`${now}`);
      this.audio.playSfx('menu');
    }
    if (this.continueLeft <= 0) {
      this.continueLayer?.destroy();
      this.continueLayer = null;
      this.goResult();
    }
  }

  private doContinue(): void {
    if (!this.continueLayer) return;
    this.continueLayer.destroy();
    this.continueLayer = null;
    this.continues += 1;
    // 아케이드 관례: 점수는 0부터, 끝자리에 이어 한 횟수를 남긴다(랭킹 공정성).
    this.scoreSys.resetRun();
    this.scoreSys.setContinueMark(this.continues);
    this.registry.set('carryScore', 0);
    const preset = this.getPreset();
    this.clearEnemyBullets();
    this.player.revive(preset.lives, Math.max(1, preset.startBombs), this.player.x, this.player.y);
    this.gameOverPending = false;
    this.audio.startMusic(this.bossState === 'active' || this.bossState === 'talk' ? 'boss' : STAGES[this.stageIndex].music);
    this.fx.floatingText(this.player.x, this.player.y - 40, 'CONTINUE', '#ffd75e', 22);
  }

  // -- 보스 흐름 ------------------------------------------------------------------

  private onBossDefeated(): void {
    const boss = this.boss;
    if (!boss || this.bossState !== 'active') return;
    this.bossState = 'dying';
    this.convertEnemyBulletsToCoins(this.bossId.startsWith('midboss') ? 50 : 100);
    const bx = boss.x;
    const by = boss.y;
    for (let i = 0; i < 8; i += 1) {
      this.time.delayedCall(i * 180, () => {
        if (!this.scene.isActive()) return;
        this.fx.explosion(bx + Phaser.Math.Between(-90, 90), by + Phaser.Math.Between(-70, 70), 1.2, 0xffb347);
        this.audio.playSfx('explode');
      });
    }
    this.time.delayedCall(1500, () => {
      if (!this.scene.isActive()) return;
      this.fx.explosion(bx, by, 3, 0xffffff);
      this.audio.playSfx('bossDie');
      this.hitStop(300);
      this.shake(0.012, 500);
      this.clearEnemyBullets();
      try {
        boss.destroy();
      } catch {
        // 무시
      }
      this.boss = null;
      this.hud.hideBoss();
      const midboss = this.bossId.startsWith('midboss');
      if (midboss) {
        // 중간보스: 드롭 후 웨이브 재개
        this.spawnItem('P', bx - 30, by);
        this.spawnItem('G', bx + 30, by);
        this.bossState = 'none';
        this.spawner.setSuspended(false);
        this.setScrollSpeed(1);
        this.audio.startMusic(STAGES[this.stageIndex].music);
      } else {
        // 최종 보스: 풍성한 드롭 후 클리어 패널
        this.spawnItem('P', bx - 60, by - 20);
        this.spawnItem('B', bx, by);
        this.spawnItem('G', bx + 50, by - 30);
        this.spawnItem('G', bx + 20, by + 40);
        this.bossState = 'done';
        this.audio.startMusic(STAGES[this.stageIndex].music);
        this.showClearPanel();
      }
    });
  }

  private showClearPanel(): void {
    const maxCombo = Math.max(this.carriedMaxCombo, this.scoreSys.bestCombo);
    const enemyBonus = this.stageKills * 100;
    const comboBonus = maxCombo * 50;
    const noMissBonus = this.noMiss ? 10000 : 0;
    const lifeBonus = this.player.getLives() * 2000;
    const total = enemyBonus + comboBonus + noMissBonus + lifeBonus;
    this.scoreSys.addRaw(total);

    const depth = 900;
    const c = this.add.container(0, 0).setDepth(depth).setScrollFactor(0);
    const dim = this.add.rectangle(0, 0, WIDTH, HEIGHT, 0x05070d, 0.78).setOrigin(0);
    const title = this.add
      .text(WIDTH / 2, 190, 'STAGE CLEAR', { fontFamily: FONT, fontSize: '52px', color: '#ffd75e', fontStyle: 'bold' })
      .setOrigin(0.5);
    const rows: Array<[string, string]> = [
      [`ENEMY BONUS  ${this.stageKills} x 100`, `${enemyBonus}`],
      [`COMBO BONUS  ${maxCombo} x 50`, `${comboBonus}`],
      [`NO MISS BONUS`, `${noMissBonus}`],
      [`REMAINING LIFE  ${this.player.getLives()} x 2000`, `${lifeBonus}`],
      ['TOTAL', `${this.scoreSys.currentScore}`],
    ];
    c.add([dim, title]);
    rows.forEach(([label, value], i) => {
      const y = 290 + i * 44;
      const lt = this.add
        .text(WIDTH / 2 - 260, y, label, { fontFamily: FONT, fontSize: '22px', color: i === 4 ? '#ffd75e' : '#e8f2ff' })
        .setOrigin(0, 0.5);
      const vt = this.add
        .text(WIDTH / 2 + 260, y, value, { fontFamily: FONT, fontSize: '22px', color: i === 4 ? '#ffd75e' : '#ffffff' })
        .setOrigin(1, 0.5);
      c.add([lt, vt]);
    });
    const hint = this.add
      .text(WIDTH / 2, 560, 'Z: SKIP', { fontFamily: FONT, fontSize: '18px', color: '#8fd3ff' })
      .setOrigin(0.5);
    c.add(hint);
    c.setAlpha(0);
    this.tweens.add({ targets: c, alpha: 1, duration: 350, ease: 'Cubic.easeOut' });

    this.clearShown = true;
    this.clearReadyAt = this.time.now + 600;
    this.time.delayedCall(4000, () => {
      if (!this.scene.isActive()) return;
      this.advanceStage();
    });
  }

  private advanceStage(): void {
    if (this.advanced || this.gameOverPending) return;
    this.advanced = true;
    this.scoreSys.checkAndSaveHiScore();
    this.audio.stopMusic();
    if (this.stageIndex >= STAGES.length - 1) {
      this.scene.start('Ending', {
        charIndex: this.player.getCharIndex(),
        score: this.scoreSys.currentScore,
        difficulty: this.difficulty,
        loop: this.loop,
        lives: this.player.getLives(),
        bombs: this.player.getBombs(),
        power: this.player.getPower(),
        continues: this.continues,
      });
      return;
    }
    // 스테이지 사이 스토리 컷신(장 번호 = 다음 스테이지 번호)을 거쳐 다음 스테이지로
    const next: GameSceneData = {
      stageIndex: this.stageIndex + 1,
      score: this.scoreSys.currentScore,
      lives: this.player.getLives(),
      bombs: Math.max(this.getPreset().startBombs, this.player.getBombs()),
      power: this.player.getPower(),
      charIndex: this.player.getCharIndex(),
      difficulty: this.difficulty,
      maxCombo: Math.max(this.carriedMaxCombo, this.scoreSys.bestCombo),
      loop: this.loop,
      continues: this.continues,
    };
    // 2주차는 이야기를 이미 봤으므로 컷신 없이 바로 이어 간다.
    if (this.loop >= MAX_LOOP) this.scene.restart(next);
    else this.scene.start('Story', { chapter: this.stageIndex + 1, next });
  }

  // -- 연출 ------------------------------------------------------------------

  private showTitleCard(nameEng: string, nameKor: string, assist: string): void {
    const base = this.stageIndex >= STAGES.length - 1 ? 'FINAL' : `STAGE ${this.stageIndex + 1}`;
    const stageNo = this.loop >= MAX_LOOP ? `2주차 ${base}` : base;
    const t1 = this.add
      .text(WIDTH / 2, 300, `${stageNo} — ${nameKor}`, {
        fontFamily: FONT,
        fontSize: '46px',
        color: '#ffffff',
        fontStyle: 'bold',
        stroke: '#101020',
        strokeThickness: 6,
      })
      .setOrigin(0.5)
      .setDepth(850)
      .setAlpha(0);
    const t2 = this.add
      .text(WIDTH / 2, 352, nameEng, { fontFamily: FONT, fontSize: '24px', color: '#8fd3ff' })
      .setOrigin(0.5)
      .setDepth(850)
      .setAlpha(0);
    const lines = [t1, t2];
    if (assist) {
      lines.push(
        this.add
          .text(WIDTH / 2, 398, `어시스트 켜짐: ${assist}\n타이틀 SETTINGS에서 끄고 켤 수 있어요`, {
            fontFamily: FONT,
            fontSize: '18px',
            color: '#7ff0c4',
            align: 'center',
            lineSpacing: 6,
            stroke: '#05040f',
            strokeThickness: 4,
          })
          .setOrigin(0.5, 0)
          .setDepth(850)
          .setAlpha(0),
      );
    }
    this.tweens.add({ targets: lines, alpha: 1, duration: 450, ease: 'Cubic.easeOut' });
    this.time.delayedCall(assist ? 3200 : 1900, () => {
      this.tweens.add({
        targets: lines,
        alpha: 0,
        duration: 600,
        onComplete: () => {
          for (const t of lines) t.destroy();
        },
      });
    });
  }

  private showWarning(done: () => void): void {
    const warn = this.add
      .text(WIDTH / 2, 320, '!! WARNING !!', {
        fontFamily: FONT,
        fontSize: '72px',
        color: '#ff2d3f',
        fontStyle: 'bold',
        stroke: '#300000',
        strokeThickness: 8,
      })
      .setOrigin(0.5)
      .setDepth(860);
    this.tweens.add({ targets: warn, alpha: 0.15, duration: 220, yoyo: true, repeat: 9 });
    this.time.delayedCall(2200, () => {
      warn.destroy();
      done();
    });
  }

  private showBossName(name: string): void {
    const t = this.add
      .text(WIDTH / 2, 250, name, {
        fontFamily: FONT,
        fontSize: '40px',
        color: '#ffd75e',
        fontStyle: 'bold',
        stroke: '#201000',
        strokeThickness: 6,
      })
      .setOrigin(0.5)
      .setDepth(860)
      .setAlpha(0);
    this.tweens.add({ targets: t, alpha: 1, duration: 350 });
    this.time.delayedCall(1900, () => {
      this.tweens.add({
        targets: t,
        alpha: 0,
        duration: 500,
        onComplete: () => t.destroy(),
      });
    });
  }

  private buildPauseLayer(): void {
    const dim = this.add.rectangle(0, 0, WIDTH, HEIGHT, 0x05070d, 0.72).setOrigin(0);
    const title = this.add
      .text(WIDTH / 2, 280, 'PAUSED', { fontFamily: FONT, fontSize: '56px', color: '#ffffff', fontStyle: 'bold' })
      .setOrigin(0.5);
    const g1 = this.add
      .text(WIDTH / 2, 350, 'ESC / Z: RESUME', { fontFamily: FONT, fontSize: '22px', color: '#8fd3ff' })
      .setOrigin(0.5);
    const g2 = this.add
      .text(WIDTH / 2, 384, 'X: QUIT TO TITLE', { fontFamily: FONT, fontSize: '22px', color: '#8fd3ff' })
      .setOrigin(0.5);
    const c = this.add.container(0, 0, [dim, title, g1, g2]).setDepth(950).setVisible(false);
    this.pauseLayer = c;
  }

  private setPaused(p: boolean): void {
    if (p === this.paused) return;
    this.paused = p;
    if (p) {
      this.physics.world.pause();
      this.tweens.paused = true;
      this.time.paused = true;
      this.pauseLayer?.setVisible(true);
    } else {
      this.physics.world.resume();
      this.tweens.paused = false;
      this.time.paused = false;
      this.pauseLayer?.setVisible(false);
    }
  }

  private toggleDebugDraw(): void {
    const w = this.physics.world;
    try {
      if (w.debugGraphic) {
        w.debugGraphic.setVisible(!w.debugGraphic.visible);
      } else {
        w.createDebugGraphic();
      }
    } catch {
      // 무시
    }
  }

  // -- HUD ------------------------------------------------------------------

  private refreshHud(): void {
    const d = this.scoreSys.getDisplay();
    this.hud.update(
      {
        score: d.score,
        hi: d.hi,
        newHigh: d.newHigh,
        combo: d.combo,
        mult: d.mult,
        comboLeft: this.scoreSys.comboTimeLeft,
        lives: this.player.getLives(),
        bombs: this.player.getBombs(),
        maxBombs: this.player.getMaxBombs(),
        power: this.player.getPower(),
      },
      this.player,
    );
  }

  // -- 풀 ------------------------------------------------------------------

  private allocBullet(
    pool: Bullet[],
    group: Phaser.Physics.Arcade.Group,
    max: number,
    tex: string,
    depth: number,
  ): Bullet | null {
    for (const b of pool) {
      if (!b.active) return b;
    }
    if (pool.length >= max) return null;
    const b = new Bullet(this, -100, -100, tex);
    b.kill();
    b.setDepth(depth);
    pool.push(b);
    group.add(b);
    return b;
  }
}
