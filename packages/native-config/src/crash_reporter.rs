#[cfg(target_os = "macos")]
mod mach {
    use std::ffi::c_char;

    pub type Port = u32;
    pub type KernReturn = i32;
    pub type ExceptionMask = u32;
    pub type Behavior = i32;
    pub type Flavor = i32;

    pub const KERN_SUCCESS: KernReturn = 0;
    pub const PORT_NULL: Port = 0;
    pub const EXC_MASK_CRASH: ExceptionMask = 1 << 10;
    pub const EXC_MASK_RESOURCE: ExceptionMask = 1 << 11;
    pub const EXCEPTION_STATE_IDENTITY: Behavior = 3;
    pub const MACH_EXCEPTION_CODES: Behavior = i32::MIN;
    #[cfg(target_arch = "aarch64")]
    pub const MACHINE_THREAD_STATE: Flavor = 1;
    #[cfg(target_arch = "x86_64")]
    pub const MACHINE_THREAD_STATE: Flavor = 7;

    extern "C" {
        static mach_task_self_: Port;
        pub static bootstrap_port: Port;
        pub fn bootstrap_look_up(
            bootstrap: Port,
            service_name: *const c_char,
            service: *mut Port,
        ) -> KernReturn;
        pub fn task_set_exception_ports(
            task: Port,
            mask: ExceptionMask,
            port: Port,
            behavior: Behavior,
            flavor: Flavor,
        ) -> KernReturn;
        pub fn mach_port_deallocate(task: Port, name: Port) -> KernReturn;
    }

    pub fn task_self() -> Port {
        unsafe { mach_task_self_ }
    }
}

#[cfg(target_os = "macos")]
const CRASH_REPORTER_MASKS: mach::ExceptionMask = mach::EXC_MASK_CRASH | mach::EXC_MASK_RESOURCE;

#[cfg(target_os = "macos")]
const CRASH_REPORTER_BEHAVIOR: mach::Behavior =
    mach::EXCEPTION_STATE_IDENTITY | mach::MACH_EXCEPTION_CODES;

#[cfg(target_os = "macos")]
fn system_crash_reporter() -> mach::Port {
    let mut port = mach::PORT_NULL;
    let found = unsafe {
        mach::bootstrap_look_up(
            mach::bootstrap_port,
            c"com.apple.ReportCrash".as_ptr(),
            &mut port,
        )
    };
    if found == mach::KERN_SUCCESS {
        port
    } else {
        mach::PORT_NULL
    }
}

#[cfg(target_os = "macos")]
fn hand_crash_exceptions_to(port: mach::Port) -> mach::KernReturn {
    unsafe {
        mach::task_set_exception_ports(
            mach::task_self(),
            CRASH_REPORTER_MASKS,
            port,
            CRASH_REPORTER_BEHAVIOR,
            mach::MACHINE_THREAD_STATE,
        )
    }
}

#[cfg(target_os = "macos")]
pub fn adopt_system_crash_reporter() -> Result<(), String> {
    let reporter = system_crash_reporter();
    let mut outcome = hand_crash_exceptions_to(reporter);
    if reporter != mach::PORT_NULL {
        if outcome != mach::KERN_SUCCESS {
            outcome = hand_crash_exceptions_to(mach::PORT_NULL);
        }
        unsafe { mach::mach_port_deallocate(mach::task_self(), reporter) };
    }
    if outcome == mach::KERN_SUCCESS {
        Ok(())
    } else {
        Err(format!("task_set_exception_ports: kern_return_t {outcome}"))
    }
}

#[cfg(not(target_os = "macos"))]
pub fn adopt_system_crash_reporter() -> Result<(), String> {
    Ok(())
}
