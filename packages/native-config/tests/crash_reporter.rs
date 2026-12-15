#![cfg(target_os = "macos")]

use open_knowledge_native_config::adopt_system_crash_reporter;
use std::ffi::{c_char, c_int, CString, OsString};
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::ffi::OsStringExt;

type Port = u32;
type KernReturn = i32;
type ExceptionMask = u32;
type Behavior = i32;
type Flavor = i32;

const KERN_SUCCESS: KernReturn = 0;
const PORT_NULL: Port = 0;
const CRASH_REPORTER_BEHAVIOR: Behavior = 3 | i32::MIN;
#[cfg(target_arch = "aarch64")]
const MACHINE_THREAD_STATE: Flavor = 1;
#[cfg(target_arch = "x86_64")]
const MACHINE_THREAD_STATE: Flavor = 7;

const EXC_MASK_CRASH: ExceptionMask = 1 << 10;
const EXC_MASK_RESOURCE: ExceptionMask = 1 << 11;
const EXC_MASK_CORPSE_NOTIFY: ExceptionMask = 1 << 13;
const EXC_TYPES_COUNT: usize = 14;
const MACH_PORT_RIGHT_SEND: u32 = 0;
const MACH_PORT_RIGHT_RECEIVE: u32 = 1;
const MACH_MSG_TYPE_MAKE_SEND: u32 = 20;
const MACH_MSG_TYPE_MAKE_SEND_ONCE: u32 = 21;
const MACH_NOTIFY_NO_SENDERS: i32 = 70;
const MACH_RCV_MSG: i32 = 2;
const MACH_RCV_TIMEOUT: i32 = 0x100;
const MACH_RCV_TIMED_OUT: KernReturn = 0x1000_4003;
const NOTIFICATION_WAIT_MS: u32 = 10_000;
const CHILD_ROLE: &str = "OK_NATIVE_CONFIG_CRASH_REPORTER_CHILD";
const CHILD_TEST: &str = "inherited_handler_child_entry";
const CHILD_READY: &str = "crash-reporter-child-ready";

#[repr(C)]
struct MessageHeader {
    bits: u32,
    size: u32,
    remote_port: Port,
    local_port: Port,
    voucher_port: Port,
    id: i32,
}

#[repr(C, align(8))]
struct ReceiveBuffer {
    header: MessageHeader,
    body: [u8; 512],
}

extern "C" {
    static mach_task_self_: Port;
    static bootstrap_port: Port;
    fn bootstrap_look_up(bootstrap: Port, service_name: *const c_char, service: *mut Port)
        -> KernReturn;
    fn task_set_exception_ports(
        task: Port,
        mask: ExceptionMask,
        port: Port,
        behavior: Behavior,
        flavor: Flavor,
    ) -> KernReturn;
    fn mach_port_allocate(task: Port, right: u32, name: *mut Port) -> KernReturn;
    fn mach_port_insert_right(task: Port, name: Port, right: Port, kind: u32) -> KernReturn;
    fn mach_port_mod_refs(task: Port, name: Port, right: u32, delta: i32) -> KernReturn;
    fn mach_port_request_notification(
        task: Port,
        name: Port,
        id: i32,
        sync: u32,
        notify: Port,
        notify_kind: u32,
        previous: *mut Port,
    ) -> KernReturn;
    fn mach_msg(
        message: *mut MessageHeader,
        option: i32,
        send_size: u32,
        receive_size: u32,
        receive_name: Port,
        timeout: u32,
        notify: Port,
    ) -> KernReturn;
    fn task_get_exception_ports(
        task: Port,
        mask: ExceptionMask,
        masks: *mut ExceptionMask,
        count: *mut u32,
        handlers: *mut Port,
        behaviors: *mut Behavior,
        flavors: *mut Flavor,
    ) -> KernReturn;
    fn posix_spawnattr_setexceptionports_np(
        attributes: *mut libc::posix_spawnattr_t,
        mask: ExceptionMask,
        port: Port,
        behavior: Behavior,
        flavor: Flavor,
    ) -> c_int;
}

fn task_self() -> Port {
    unsafe { mach_task_self_ }
}

fn system_crash_reporter() -> Port {
    let mut port = PORT_NULL;
    let found = unsafe {
        bootstrap_look_up(bootstrap_port, c"com.apple.ReportCrash".as_ptr(), &mut port)
    };
    assert_eq!(found, KERN_SUCCESS, "com.apple.ReportCrash is reachable");
    port
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Handler {
    masks: ExceptionMask,
    port: Port,
    behavior: Behavior,
    flavor: Flavor,
}

fn task_handlers(mask: ExceptionMask) -> Vec<Handler> {
    let mut masks = [0; EXC_TYPES_COUNT];
    let mut ports = [PORT_NULL; EXC_TYPES_COUNT];
    let mut behaviors = [0; EXC_TYPES_COUNT];
    let mut flavors = [0; EXC_TYPES_COUNT];
    let mut count = EXC_TYPES_COUNT as u32;
    let read = unsafe {
        task_get_exception_ports(
            task_self(),
            mask,
            masks.as_mut_ptr(),
            &mut count,
            ports.as_mut_ptr(),
            behaviors.as_mut_ptr(),
            flavors.as_mut_ptr(),
        )
    };
    assert_eq!(read, KERN_SUCCESS, "task_get_exception_ports");
    (0..count as usize)
        .map(|index| Handler {
            masks: masks[index],
            port: ports[index],
            behavior: behaviors[index],
            flavor: flavors[index],
        })
        .collect()
}

fn handler_for(handlers: &[Handler], mask: ExceptionMask) -> Port {
    handlers
        .iter()
        .find(|handler| handler.masks & mask == mask)
        .map_or(PORT_NULL, |handler| handler.port)
}

fn set_task_handler(mask: ExceptionMask, port: Port, behavior: Behavior, flavor: Flavor) {
    let set = unsafe { task_set_exception_ports(task_self(), mask, port, behavior, flavor) };
    assert_eq!(set, KERN_SUCCESS, "task_set_exception_ports");
}

struct RestoreTaskHandlers(Vec<Handler>);

impl Drop for RestoreTaskHandlers {
    fn drop(&mut self) {
        for handler in &self.0 {
            if handler.port == PORT_NULL {
                set_task_handler(
                    handler.masks,
                    PORT_NULL,
                    CRASH_REPORTER_BEHAVIOR,
                    MACHINE_THREAD_STATE,
                );
            } else {
                set_task_handler(
                    handler.masks,
                    handler.port,
                    handler.behavior,
                    handler.flavor,
                );
            }
        }
    }
}

struct ReceiveRight(Port);

impl ReceiveRight {
    fn new() -> Self {
        let mut name = PORT_NULL;
        let allocated =
            unsafe { mach_port_allocate(task_self(), MACH_PORT_RIGHT_RECEIVE, &mut name) };
        assert_eq!(allocated, KERN_SUCCESS, "mach_port_allocate");
        let right = Self(name);
        let inserted =
            unsafe { mach_port_insert_right(task_self(), name, name, MACH_MSG_TYPE_MAKE_SEND) };
        assert_eq!(inserted, KERN_SUCCESS, "mach_port_insert_right");
        right
    }

    fn drop_own_send_right(&self) {
        let dropped =
            unsafe { mach_port_mod_refs(task_self(), self.0, MACH_PORT_RIGHT_SEND, -1) };
        assert_eq!(dropped, KERN_SUCCESS, "mach_port_mod_refs send");
    }

    fn notify_when_no_senders(&self) {
        let mut previous = PORT_NULL;
        let requested = unsafe {
            mach_port_request_notification(
                task_self(),
                self.0,
                MACH_NOTIFY_NO_SENDERS,
                0,
                self.0,
                MACH_MSG_TYPE_MAKE_SEND_ONCE,
                &mut previous,
            )
        };
        assert_eq!(requested, KERN_SUCCESS, "mach_port_request_notification");
    }

    fn no_senders_within(&self, timeout_ms: u32) -> bool {
        let mut buffer = ReceiveBuffer {
            header: MessageHeader {
                bits: 0,
                size: 0,
                remote_port: PORT_NULL,
                local_port: PORT_NULL,
                voucher_port: PORT_NULL,
                id: 0,
            },
            body: [0; 512],
        };
        let received = unsafe {
            mach_msg(
                &mut buffer.header,
                MACH_RCV_MSG | MACH_RCV_TIMEOUT,
                0,
                std::mem::size_of::<ReceiveBuffer>() as u32,
                self.0,
                timeout_ms,
                PORT_NULL,
            )
        };
        if received == MACH_RCV_TIMED_OUT {
            return false;
        }
        assert_eq!(received, KERN_SUCCESS, "mach_msg receive");
        assert_eq!(buffer.header.id, MACH_NOTIFY_NO_SENDERS);
        true
    }
}

impl Drop for ReceiveRight {
    fn drop(&mut self) {
        unsafe { mach_port_mod_refs(task_self(), self.0, MACH_PORT_RIGHT_RECEIVE, -1) };
    }
}

struct Child {
    pid: libc::pid_t,
    stdin: Option<OwnedFd>,
    stdout: BufReader<File>,
}

impl Child {
    fn spawn(role: &str, inherited_handler: Port) -> Self {
        let executable = std::env::current_exe().expect("test binary path");
        let program = CString::new(executable.into_os_string().into_vec()).unwrap();
        let arguments = [
            program.clone(),
            CString::new(CHILD_TEST).unwrap(),
            CString::new("--exact").unwrap(),
            CString::new("--nocapture").unwrap(),
            CString::new("--test-threads=1").unwrap(),
        ];
        let environment: Vec<CString> = std::env::vars_os()
            .filter(|(name, _)| name != CHILD_ROLE)
            .chain(std::iter::once((CHILD_ROLE.into(), OsString::from(role))))
            .map(|(name, value)| {
                let mut entry = name.into_vec();
                entry.push(b'=');
                entry.extend(value.into_vec());
                CString::new(entry).unwrap()
            })
            .collect();
        let argv: Vec<*mut c_char> = arguments
            .iter()
            .map(|argument| argument.as_ptr().cast_mut())
            .chain(std::iter::once(std::ptr::null_mut()))
            .collect();
        let envp: Vec<*mut c_char> = environment
            .iter()
            .map(|entry| entry.as_ptr().cast_mut())
            .chain(std::iter::once(std::ptr::null_mut()))
            .collect();
        let (stdin_read, stdin_write) = std::io::pipe().unwrap();
        let (stdout_read, stdout_write) = std::io::pipe().unwrap();
        let mut pid: libc::pid_t = 0;
        unsafe {
            let mut actions: libc::posix_spawn_file_actions_t = std::ptr::null_mut();
            assert_eq!(libc::posix_spawn_file_actions_init(&mut actions), 0);
            assert_eq!(
                libc::posix_spawn_file_actions_adddup2(&mut actions, stdin_read.as_raw_fd(), 0),
                0
            );
            assert_eq!(
                libc::posix_spawn_file_actions_adddup2(
                    &mut actions,
                    stdout_write.as_raw_fd(),
                    1
                ),
                0
            );
            let mut attributes: libc::posix_spawnattr_t = std::ptr::null_mut();
            assert_eq!(libc::posix_spawnattr_init(&mut attributes), 0);
            assert_eq!(
                posix_spawnattr_setexceptionports_np(
                    &mut attributes,
                    EXC_MASK_CRASH | EXC_MASK_RESOURCE,
                    inherited_handler,
                    CRASH_REPORTER_BEHAVIOR,
                    MACHINE_THREAD_STATE,
                ),
                0
            );
            let spawned = libc::posix_spawn(
                &mut pid,
                program.as_ptr(),
                &actions,
                &attributes,
                argv.as_ptr(),
                envp.as_ptr(),
            );
            libc::posix_spawnattr_destroy(&mut attributes);
            libc::posix_spawn_file_actions_destroy(&mut actions);
            assert_eq!(spawned, 0, "posix_spawn");
        }
        drop(stdin_read);
        drop(stdout_write);
        Self {
            pid,
            stdin: Some(stdin_write.into()),
            stdout: BufReader::new(File::from(OwnedFd::from(stdout_read))),
        }
    }

    fn wait_until_ready(&mut self) {
        let mut line = String::new();
        loop {
            line.clear();
            let read = self.stdout.read_line(&mut line).unwrap();
            assert_ne!(read, 0, "the child exited before it was ready");
            if line.contains(CHILD_READY) {
                return;
            }
        }
    }

    fn finish(&mut self) {
        self.stdin.take();
        let mut status = 0;
        let waited = unsafe { libc::waitpid(self.pid, &mut status, 0) };
        assert_eq!(waited, self.pid, "waitpid");
        assert!(
            libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0,
            "the child failed with wait status {status}"
        );
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        if self.stdin.take().is_some() {
            let mut status = 0;
            unsafe { libc::waitpid(self.pid, &mut status, 0) };
        }
    }
}

fn child_with_inherited_handler(role: &str) -> (ReceiveRight, Child) {
    let handler = ReceiveRight::new();
    let mut child = Child::spawn(role, handler.0);
    handler.drop_own_send_right();
    handler.notify_when_no_senders();
    child.wait_until_ready();
    (handler, child)
}

#[test]
fn inherited_handler_child_entry() {
    let Some(role) = std::env::var_os(CHILD_ROLE) else {
        return;
    };
    if role == "adopt" {
        adopt_system_crash_reporter().expect("adopts the system crash reporter");
    }
    println!("{CHILD_READY}");
    std::io::stdin()
        .read_to_end(&mut Vec::new())
        .expect("reads until the parent closes stdin");
}

#[test]
fn a_child_that_adopts_the_system_reporter_releases_the_handler_it_inherited() {
    let (handler, mut child) = child_with_inherited_handler("adopt");
    assert!(
        handler.no_senders_within(NOTIFICATION_WAIT_MS),
        "the inherited handler still had a sender while the child lived"
    );
    child.finish();
}

#[test]
fn a_child_that_keeps_its_inherited_handler_holds_it_until_it_exits() {
    let (handler, mut child) = child_with_inherited_handler("keep");
    assert!(
        !handler.no_senders_within(0),
        "the inherited handler lost its last sender while the child lived"
    );
    child.finish();
    assert!(
        handler.no_senders_within(NOTIFICATION_WAIT_MS),
        "the inherited handler kept a sender after the child exited"
    );
}

#[test]
fn crash_and_resource_exceptions_go_to_the_system_reporter_and_corpse_notification_stays() {
    let reporter = system_crash_reporter();
    let inherited = ReceiveRight::new();
    let corpse_notify = ReceiveRight::new();
    let _restore = RestoreTaskHandlers(task_handlers(
        EXC_MASK_CRASH | EXC_MASK_RESOURCE | EXC_MASK_CORPSE_NOTIFY,
    ));
    set_task_handler(
        EXC_MASK_CRASH | EXC_MASK_RESOURCE,
        inherited.0,
        CRASH_REPORTER_BEHAVIOR,
        MACHINE_THREAD_STATE,
    );
    set_task_handler(
        EXC_MASK_CORPSE_NOTIFY,
        corpse_notify.0,
        CRASH_REPORTER_BEHAVIOR,
        MACHINE_THREAD_STATE,
    );

    adopt_system_crash_reporter().expect("adopts the system crash reporter");

    let handlers = task_handlers(EXC_MASK_CRASH | EXC_MASK_RESOURCE | EXC_MASK_CORPSE_NOTIFY);
    assert_eq!(handler_for(&handlers, EXC_MASK_CRASH), reporter);
    assert_eq!(handler_for(&handlers, EXC_MASK_RESOURCE), reporter);
    assert_eq!(
        handler_for(&handlers, EXC_MASK_CORPSE_NOTIFY),
        corpse_notify.0
    );
}
