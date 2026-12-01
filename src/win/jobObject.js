'use strict';
/**
 * Windows Job Object with KILL_ON_JOB_CLOSE. The caller joins a job; every process it starts
 * afterwards (render worker -> Edge and helpers) is in it too. When the caller dies - even from a
 * hard kill - Windows terminates the whole tree: no orphaned Edge, no locked profile, a clean
 * restart every time. Jobs nest on Windows 8+ (works inside Task Scheduler's own job).
 */
const { IS_WIN } = require('../env');

let keep = null; // the job handle must stay referenced for the life of the process

function killChildrenWithMe() {
  if (!IS_WIN || keep) return Boolean(keep);
  try {
    const koffi = require('koffi');
    const kernel32 = koffi.load('kernel32.dll');
    koffi.pointer('JOB_HANDLE', koffi.opaque());
    const CreateJobObjectW = kernel32.func('JOB_HANDLE __stdcall CreateJobObjectW(void *attrs, const char16_t *name)');
    const SetInformationJobObject = kernel32.func(
      'bool __stdcall SetInformationJobObject(JOB_HANDLE job, int infoClass, void *info, uint32_t length)'
    );
    const AssignProcessToJobObject = kernel32.func('bool __stdcall AssignProcessToJobObject(JOB_HANDLE job, void *process)');
    const GetCurrentProcess = kernel32.func('void * __stdcall GetCurrentProcess()');

    const job = CreateJobObjectW(null, null);
    if (!job) return false;
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on x64; LimitFlags at offset 16.
    const info = Buffer.alloc(144);
    info.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!SetInformationJobObject(job, 9, info, info.length)) return false; // JobObjectExtendedLimitInformation
    if (!AssignProcessToJobObject(job, GetCurrentProcess())) return false;
    keep = job;
    return true;
  } catch (error) {
    return false;
  }
}

module.exports = { killChildrenWithMe };
