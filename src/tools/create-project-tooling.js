const { createChannelAdapter } = require("../adapters/channel");
const { SessionStore } = require("../adapters/runtime/codex/session-store");
const { createTimelineIntegration } = require("../integrations/timeline");
const { ChannelFileService } = require("../services/channel-file-service");
const { DiaryService } = require("../services/diary-service");
const { ReminderService } = require("../services/reminder-service");
const { StickerService } = require("../services/sticker-service");
const { SystemMessageService } = require("../services/system-message-service");
const { TimelineService } = require("../services/timeline-service");
const { TimeManagerService } = require("../services/time-manager-service");
const { HealthService } = require("../services/health-service");
const { LifeSystemService } = require("../services/life-system-service");
const { HabitsService } = require("../services/habits-service");
const { PlanningService } = require("../services/planning-service");
const { DeviceObserverService } = require("../services/device-observer-service");
const { DesktopPetService } = require("../services/desktop-pet-service");
const { createDesktopPetAdapter } = require("../adapters/desktop-pet");
const { NudgePool } = require("../core/nudge-pool");
const { RuntimeContextStore } = require("./runtime-context-store");
const { ProjectToolHost } = require("./tool-host");
const { SemanticLocationService } = require("../services/semantic-location-service");
const { WeatherOutlookService } = require("../services/weather-outlook-service");

function createProjectTooling(config, options = {}) {
  const sessionStore = options.sessionStore || new SessionStore({
    filePath: config.sessionsFile,
    runtimeId: config.runtime || "codex",
  });
  const channelAdapter = options.channelAdapter || createChannelAdapter(config);
  const timelineIntegration = options.timelineIntegration || createTimelineIntegration(config);
  const runtimeContextStore = options.runtimeContextStore || new RuntimeContextStore({
    filePath: config.projectToolContextFile,
  });
  const channelFile = new ChannelFileService({ config, channelAdapter, sessionStore });
  const reminder = new ReminderService({ config, sessionStore });
  const timeManager = new TimeManagerService({ config });
  const services = {
    diary: new DiaryService({ config }),
    reminder,
    system: new SystemMessageService({ config, sessionStore }),
    channelFile,
    sticker: new StickerService({ config, channelAdapter, sessionStore, channelFileService: channelFile }),
    timeline: new TimelineService({ config, timelineIntegration, sessionStore }),
    timeManager,
    nudgePool: new NudgePool({ filePath: config.nudgePoolFile }),
    health: new HealthService({ config }),
    lifeSystem: new LifeSystemService({ config }),
    habits: new HabitsService({ config }),
    deviceObserver: new DeviceObserverService({ config }),
    desktopPet: new DesktopPetService({
      config,
      adapter: createDesktopPetAdapter(config),
    }),
    weather: new WeatherOutlookService({ config }),
    whereabouts: new SemanticLocationService({
      config: {
        storeFile: config.locationStoreFile,
        host: config.locationHost,
        port: config.locationPort,
        token: config.locationToken,
        timeZone: config.timeZone,
        historyLimit: config.locationHistoryLimit,
        transitionLimit: config.locationMovementEventLimit,
        allowedPlaces: config.locationAllowedPlaces,
      },
    }),
  };
  services.planning = new PlanningService({ config, timeManager, reminder, habits: services.habits });
  const toolHost = new ProjectToolHost({
    services,
    runtimeContextStore,
    config,
  });
  return {
    services,
    toolHost,
    runtimeContextStore,
  };
}

module.exports = { createProjectTooling };
