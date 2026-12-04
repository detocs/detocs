import { Error as ChainableError } from 'chainable-error';
import findProcess from 'find-process';
import { promises as fs, statSync } from 'fs';
import { ResultAsync, err, ok, okAsync } from 'neverthrow';
import ObsWebSocket, { OBSEventTypes, OBSResponseTypes, RequestBatchExecutionType, ResponseMessage } from 'obs-websocket-js';
import pLimit from 'p-limit';
import { basename, dirname, extname, isAbsolute, join } from 'path';

import { Timestamp } from '@models/timestamp.ts';
import VisionMixer, { PerformanceStats, Scene, ScreenshotData, VideoInput } from '@services/vision-mixer-service.ts';
import { delayResult, race } from '@util/async.ts';
import { Config, getConfig } from '@util/configuration/config.ts';
import { getLogger } from '@util/logger.ts';
import * as png from '@util/png.ts';
import { fromMillis, toMillis } from '@util/timestamp.ts';
import uuidv4 from '@util/uuid.ts';

import { ObsConnection, ObsConnectionImpl } from './connection.ts';

interface ProcessInfo {
  pid: number;
  ppid?: number;
  uid?: number;
  gid?: number;
  name: string;
  cmd: string;
  bin: string;
}
type VideoSettings = OBSResponseTypes['GetVideoSettings'];
interface FfmpegSourceSettings {
  'is_local_file': boolean,
  'local_file': string,
}
interface VlcSourceSettings {
  'playlist': [
    {
      'hidden': boolean,
      'selected': boolean,
      'value': string,
    },
  ],
}

const logger = getLogger('services/obs');
// TODO: Get actual replay prefix from OBS
export const OBS_REPLAY_PREFIX = 'Replay';
const VIDEO_FILE_EXTENSIONS = ['.flv', '.mp4', '.mov', '.mkv', '.ts', '.m3u8'];
const VIDEO_INPUT_KINDS = ['ffmpeg_source', 'vlc_source'];

export default class ObsClient implements VisionMixer {
  private readonly obs: ObsConnection;
  private readonly config: Config['obs'];
  private readonly recordingFolderQueue = pLimit(1);
  private currentRecordingFolder?: string = undefined;
  private currentRecordingFile?: string | null = undefined;
  private videoSettings?: VideoSettings = undefined;
  private previousRecordingState?: OBSEventTypes['RecordStateChanged']['outputState'] = undefined;
  private encodingLatencyMs = 0;
  public readonly on: ObsConnection['on'];
  public readonly off: ObsConnection['off'];
  public readonly once: ObsConnection['once'];

  static getClient(): ObsClient {
    const config = getConfig().obs;
    const obsConn = new ObsConnectionImpl(new ObsWebSocket(), config);
    const obsClient = new ObsClient(obsConn, config);
    return obsClient;
  }

  public constructor(obs: ObsConnection, config: Config['obs']) {
    this.obs = obs;
    this.config = config;
    this.on = obs.on.bind(obs);
    this.off = obs.off.bind(obs);
    this.once = obs.once.bind(obs);

    this.on('Identified', () => {
      this.clearCache();
      this.getVideoDimensions()
        .andThen(this.getEncodingLatency.bind(this))
        .andThen(this.isRecording.bind(this))
        .andThen(this.getRecordingFolder.bind(this))
        .andThen(this.getRecordingFile.bind(this))
        .mapErr(logger.error);
    });
    this.on('ConnectionClosed', () => this.clearCache());
    this.onRecordingStart(() => {
      this.getEncodingLatency().mapErr(logger.error);
      // The recording file doesn't appear immediately
      setTimeout(() => this.getRecordingFile().mapErr(logger.error), 2000);
    });
    this.onRecordingStart(() => {
      this.currentRecordingFile = undefined;
    });
  }

  public name(): string {
    return 'OBS';
  }

  public connect(): ResultAsync<void, Error> {
    return ResultAsync.fromPromise(this.obs.connect(), e => e as Error);
  }

  public disconnect(): ResultAsync<void, Error> {
    return ResultAsync.fromPromise(
      this.obs.disconnect(),
      e => e as Error,
    );
  }

  public isConnected(): boolean {
    return this.obs.isConnected();
  }

  public onConnect(cb: () => void): void {
    this.on('Identified', cb);
  }

  public getVersion(): ResultAsync<string, Error> {
    return this.obs.call('GetVersion')
      .map(resp => resp.obsVersion);
  }

  public getOutputDimensions(): ResultAsync<{ width: number; height: number }, Error> {
    return this.getVideoDimensions()
      .map(resp => ({ width: resp.outputWidth, height: resp.outputHeight }));
  }

  public getPerformanceStats(): ResultAsync<PerformanceStats, Error> {
    return this.obs.call('GetStats')
      .map(resp => ({
        renderSkippedFrames: resp.renderSkippedFrames,
        renderTotalFrames: resp.renderTotalFrames,
        outputSkippedFrames: resp.outputSkippedFrames,
        outputTotalFrames: resp.outputTotalFrames,
      }));
  }

  public getSceneList(): ResultAsync<Scene[], Error> {
    return this.obs.call('GetSceneList')
      .map(({ scenes }) => {
        // OBS Studio returns scenes in reverse order for some reason
        return scenes.reverse().map(s => ({
          name: s['sceneName'] as string,
        }));
      });
  }

  public onSceneListUpdate(cb: (scenes: Scene[]) => void): void {
    const sendUpdate = (): void => {
      this.getSceneList().match(
        cb,
        logger.error,
      );
    };
    this.obs.on('SceneCreated', sendUpdate);
    this.obs.on('SceneRemoved', sendUpdate);
    this.obs.on('SceneNameChanged', sendUpdate);
    this.obs.on('Identified', sendUpdate);
    this.obs.on('ConnectionClosed', () => cb([]));
  }

  public getVideoInputList(): ResultAsync<VideoInput[], Error> {
    return this.obs.callBatch(VIDEO_INPUT_KINDS.map(kind => ({
      requestType: 'GetInputList',
      requestData: { inputKind: kind }
    })), { executionType: RequestBatchExecutionType.Parallel })
      .map(responses => (responses as ResponseMessage<'GetInputList'>[])
        .flatMap(r => r.responseData.inputs)
      )
      .map(inputs => inputs.map(i => ({
        name: i['inputName'] as string,
      })));
  }

  public onVideoInputListUpdate(cb: (inputs: VideoInput[]) => void): void {
    const sendUpdate = (): void => {
      this.getVideoInputList().match(
        cb,
        logger.error,
      );
    };
    this.obs.on('InputCreated', i => {
      if (VIDEO_INPUT_KINDS.includes(i.inputKind)) {
        sendUpdate();
      }
    });
    this.obs.on('InputRemoved', sendUpdate);
    this.obs.on('InputNameChanged', sendUpdate);
    this.obs.on('Identified', sendUpdate);
    this.obs.on('ConnectionClosed', () => cb([]));
  }

  public setVideoInputFile(
    name: string,
    path: string,
  ): ResultAsync<void, Error> {
    return this.obs.call('GetInputSettings', { inputName: name })
      .map<FfmpegSourceSettings|VlcSourceSettings|null>(({inputKind}) => {
      switch (inputKind) {
        case 'ffmpeg_source':
          return ({
            'is_local_file': true,
            'local_file': path,
          });
        case 'vlc_source':
          return ({
            'playlist': [
              {
                'hidden': false,
                'selected': false,
                'value': path,
              },
            ],
          });
        default:
          logger.warn(`Unsupported source type ${inputKind}, unable to set video file`);
          return null;
      }
    })
      .andThen(settings => {
        if (settings) {
          return this.obs.call('SetInputSettings', {
            inputName: name,
            // Satisfy this dumb JsonObject type they're using
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            inputSettings: settings as Record<string, any>,
          });
        } else {
          return okAsync(undefined);
        }
      });
  }

  public startRecording(): ResultAsync<void, Error> {
    return this.obs.call('StartRecord');
  }

  public stopRecording(): ResultAsync<void, Error> {
    // Don't return the recording file path, since this isn't available in all
    // 5.x websocket versions.
    return this.obs.call('StopRecord').map(() => undefined);
  }

  public onRecordingStart(cb: () => void): void {
    this.on('RecordStateChanged', evt => {
      if (evt.outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED' &&
        evt.outputState !== this.previousRecordingState
      ) {
        cb();
      }
      this.obs.call('GetRecordStatus')
        .map(s => logger.debug('Status after recording state change', s));
      // Ensure that all event handlers called within this tick are treated the same
      setTimeout(() => this.previousRecordingState = evt.outputState);
    });
  }

  public onRecordingStop(cb: () => void): void {
    this.on('RecordStateChanged', evt => {
      if (evt.outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPING' &&
        evt.outputState !== this.previousRecordingState
      ) {
        cb();
      }
      // Ensure that all event handlers called within this tick are treated the same
      setTimeout(() => this.previousRecordingState = evt.outputState);
    });
  }

  public isRecording(): ResultAsync<boolean, Error> {
    return this.obs.call('GetRecordStatus')
      .map(resp => resp.outputActive);
  }

  public getRecordingFormat(): ResultAsync<string, Error> {
    return this.obs.call('GetProfileParameter', {
      parameterCategory: 'Output',
      parameterName: 'Mode',
    }).andThen(({ parameterValue: outputMode }) => {
      if (outputMode === 'Simple') {
        return this.obs.call('GetProfileParameter', {
          parameterCategory: 'SimpleOutput',
          parameterName: 'RecFormat2',
        }).map(({ parameterValue }) => parameterValue);
      } else {
        return this.obs.call('GetProfileParameter', {
          parameterCategory: 'AdvOut',
          parameterName: 'RecFormat2',
        }).map(({ parameterValue }) => parameterValue);
      }
    });
  }

  public setRecordingFormat(format: string): ResultAsync<void, Error> {
    const tempProfileName = 'temp_' + uuidv4();
    return this.obs.callBatch(
      [
        {
          requestType: 'GetProfileParameter',
          requestData: {
            parameterCategory: 'Output',
            parameterName: 'Mode',
          },
        },
        {
          requestType: 'GetProfileList',
        },
      ],
      { executionType: RequestBatchExecutionType.Parallel },
    )
      .andThen(resps => {
        const [
          { responseData: paramResp },
          { responseData: profileResp },
        ] = resps as [
          ResponseMessage<'GetProfileParameter'>,
          ResponseMessage<'GetProfileList'>,
          ResponseMessage<'GetSourceScreenshot'>,
        ];
        const outputMode = paramResp.parameterValue;
        const reqData = outputMode === 'Simple'
          ? {
            parameterCategory: 'SimpleOutput',
            parameterName: 'RecFormat2',
            parameterValue: format,
          }
          : {
            parameterCategory: 'AdvOut',
            parameterName: 'RecFormat2',
            parameterValue: format,
          };
        return this.obs.call('SetProfileParameter', reqData)
          .map(() => profileResp.currentProfileName);
      })
      // Unlike updating settings in the UI, setting the recording format via
      // websocket apparently doesn't cause outputs to get reset. This results
      // in OBS giving a 'Verify that the output being used supports chapter
      // markers.' error when trying to add chapter markers, even though the
      // recording file is actually being written as Hybrid MP4.
      //
      // Unfortunately neither SetOutputSettings nor SetVideoSettings seems to
      // trigger this reset, so instead we have the ugly workaround below:
      .andThen(delayResult<string, Error>(100))
      .andThen(oldProfile => this.obs.call('CreateProfile', { profileName: tempProfileName })
        .map(() => oldProfile)
      )
      .andThen(delayResult<string, Error>(250))
      .andThen(oldProfile => this.obs.call('SetCurrentProfile', { profileName: oldProfile }))
      .andThen(delayResult<void, Error>(250))
      .andThen(() => this.obs.call('RemoveProfile', { profileName: tempProfileName }))
      .andThen(delayResult<void, Error>(100));
  }

  /**
   * Returns the unadjusted recording timestamp, for calibration convenience
   */
  public addRecordingChapterMarker(title: string): ResultAsync<string | null, Error> {
    return this.obs.callBatch(
      [
        { requestType: 'CreateRecordChapter', requestData: { chapterName: title } },
        { requestType: 'GetRecordStatus' },
      ],
      { executionType: RequestBatchExecutionType.SerialFrame },
    ).map(responses => {
      const [
        _,
        { responseData: recResp },
      ] = responses as [ResponseMessage<'CreateRecordChapter'>, ResponseMessage<'GetRecordStatus'>];
      return recResp.outputActive ? recResp.outputTimecode : null;
    });
  }

  public getEncodingLatency(): ResultAsync<number, Error> {
    return this.obs.call('GetPersistentData', {
      realm: 'OBS_WEBSOCKET_DATA_REALM_PROFILE',
      slotName: 'encodingLatencyMs',
    }).map(({ slotValue }) => {
      const latencyMs = typeof slotValue === 'number' ? slotValue : 0;
      this.encodingLatencyMs = latencyMs;
      return latencyMs;
    });
  }

  public setEncodingLatency(latencyMs: number): ResultAsync<void, Error> {
    return this.obs.call('SetPersistentData', {
      realm: 'OBS_WEBSOCKET_DATA_REALM_PROFILE',
      slotName: 'encodingLatencyMs',
      slotValue: latencyMs,
    }).map(() => {
      this.encodingLatencyMs = latencyMs;
    });
  }

  public getTimestamps(): ResultAsync<{
    streamTimestamp: Timestamp | null;
    recordingTimestamp: Timestamp | null;
  }, Error> {
    return this.obs.callBatch(
      [
        { requestType: 'GetStreamStatus' },
        { requestType: 'GetRecordStatus' },
      ],
      { executionType: RequestBatchExecutionType.SerialFrame },
    ).map(responses => {
      const [
        { responseData: streamResp },
        { responseData: recResp },
      ] = responses as [ResponseMessage<'GetStreamStatus'>, ResponseMessage<'GetRecordStatus'>];
      let recordingTimestamp: Timestamp|null = null;
      if (recResp.outputActive) {
        let recMs = toMillis(recResp.outputTimecode);
        recMs += this.encodingLatencyMs;
        recordingTimestamp = fromMillis(recMs);
      }
      return ({
        streamTimestamp: streamResp.outputActive ? streamResp.outputTimecode : null,
        recordingTimestamp,
      });
    });
  }

  private clearCache(): void {
    this.videoSettings = undefined;
    this.currentRecordingFolder = undefined;
    this.currentRecordingFile = undefined;
  }

  private getVideoDimensions(): ResultAsync<VideoSettings, Error> {
    if (this.videoSettings) {
      return okAsync(this.videoSettings);
    }
    return this.obs.call('GetVideoSettings')
      .map(resp => {
        this.videoSettings = resp;
        return resp;
      });
  }

  public getRecordingFolder(): ResultAsync<string, Error> {
    return ResultAsync.fromPromise(
      this.recordingFolderQueue(async () => {
        if (this.currentRecordingFolder) {
          return this.currentRecordingFolder;
        }
        return this.obs.call('GetRecordDirectory')
          .andThen(resp => {
            const folder = resp.recordDirectory;
            return this.absolutifyPath(folder)
              .map(folder => {
                this.currentRecordingFolder = folder;
                logger.info(`Recording folder: ${this.currentRecordingFolder}`);
                return folder;
              });
          })
          .match(
            t => t,
            e => { throw e; },
          );
      }),
      e => e as Error,
    );
  }

  private getBinPath(): ResultAsync<string, Error> {
    const configBinPath = this.config.binPath;
    if (configBinPath) {
      return okAsync(configBinPath);
    }
    const obsAddress = this.config.address;
    const obsPort = new URL(obsAddress.startsWith('http') ?
      obsAddress :
      'https://' + obsAddress
    ).port;
    return ResultAsync.fromPromise(
      findProcess('port', obsPort),
      e => e as Error,
    ).andThen(listeners => {
      if (!listeners.length) {
        return err(new Error(`No process found listening on port ${obsPort}`));
      }
      const listener = listeners[0] as ProcessInfo;
      if (!listener.bin) {
        return err(new Error(`Unable to read file path for ${listener.name}. ` +
          'Is the process running as a different user? ' +
          'Consider using the obs.binPath config setting.'));
      }
      return ok(dirname(listener.bin));
    });
  }

  private absolutifyPath(path: string): ResultAsync<string, Error> {
    if (isAbsolute(path)) {
      return okAsync(path);
    }
    // Some super cool guy is using relative paths with OBS
    logger.debug(`Non-absolute path found: ${path}\n` +
      'Attempting to find OBS binary path.');
    return this.getBinPath()
      .map(obsBinPath => {
        return join(obsBinPath, path);
      });
  }

  public getCurrentScreenshot(
    dimensions?: { height?: number; width?: number },
  ): ResultAsync<ScreenshotData, Error> {
    return this.obs.call('GetCurrentProgramScene')
      .andThen(resp => this.getSourceScreenshot(resp.currentProgramSceneName, dimensions));
  }

  public getSourceScreenshot(
    sourceName: string,
    dimensions?: { height?: number; width?: number },
  ): ResultAsync<ScreenshotData, Error> {
    return this.obs.callBatch(
      [
        { requestType: 'GetStreamStatus' },
        { requestType: 'GetRecordStatus' },
        {
          requestType: 'GetSourceScreenshot',
          requestData: {
            sourceName,
            imageFormat: 'png',
            imageWidth: dimensions?.width,
            imageHeight: dimensions?.height,
          }
        },
      ],
      { executionType: RequestBatchExecutionType.Parallel },
    ).map(resps => {
      const [
        { responseData: streamResp },
        { responseData: recResp },
        { responseData: imgResp },
      ] = resps as [
        ResponseMessage<'GetStreamStatus'>,
        ResponseMessage<'GetRecordStatus'>,
        ResponseMessage<'GetSourceScreenshot'>,
      ];
      const imgData = png.decodeBase64(imgResp.imageData);
      let recordingTimestamp: Timestamp|null = null;
      if (recResp.outputActive) {
        let recMs = toMillis(recResp.outputTimecode);
        recMs += this.encodingLatencyMs;
        recordingTimestamp = fromMillis(recMs);
      }
      return ({
        width: png.parseWidth(imgData),
        height: png.parseHeight(imgData),
        data: imgData,
        streamTimestamp: streamResp.outputActive ? streamResp.outputTimecode : null,
        recordingTimestamp,
      });
    });
  }

  public getRecordingFile(): ResultAsync<string | null, Error> {
    if (this.currentRecordingFile !== undefined) {
      return okAsync(this.currentRecordingFile);
    }
    return this.isRecording()
      .andThen(isRecording =>
        isRecording
          ? this.getRecordingFolder().andThen(getLatestRecordingFileFromFolder)
          : okAsync(null)
      )
      .map(file => {
        this.currentRecordingFile = file;
        logger.info(`Recording file: ${this.currentRecordingFile}`);
        return file;
      });
  }

  public saveReplayBuffer(): ResultAsync<string, Error> {
    const timeout = okAsync('Timed out while waiting for replay file')
      .andThen(delayResult<string, Error>(10 * 1000))
      .andThen(msg => err(new Error(msg)));

    const prom = ResultAsync.fromPromise(new Promise<string>(resolve => {
      this.obs.once('ReplayBufferSaved', evt => {
        resolve(evt.savedReplayPath);
      });
      this.obs.call('SaveReplayBuffer');
    }), e => e as Error)
      .andThen(path => this.absolutifyPath(path));

    return race([prom, timeout]);
  }
}

function getLatestRecordingFileFromFolder(folder: string): ResultAsync<string | null, Error> {
  return ResultAsync.fromPromise(
    fs.readdir(folder)
      .then(files => ({ folder, files })),
    e => new ChainableError(`Unable to read files from ${folder}`, e as Error))
    .map(async ({ folder, files }) => {
      files = files.filter(f => VIDEO_FILE_EXTENSIONS.includes(extname(f)))
        .filter(f => !basename(f).startsWith(OBS_REPLAY_PREFIX));
      const timestamps = files.reduce((map: Map<string, number>, file: string) => {
        const stat = statSync(join(folder, file));
        map.set(file, stat.birthtimeMs);
        return map;
      }, new Map());
      files.sort((a: string, b: string) => (timestamps.get(a) || 0) - (timestamps.get(b) || 0));
      const file = join(folder, files.pop() || '');

      return file;
    });
}
