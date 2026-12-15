// FIXTURE — drives `settings-nav-button.uncached.test.ts` via shell-out to
// oxlint. Positive cases must fire; negative cases must not.

declare const Link: any;
declare const Button: any;
declare const SettingsNavButton: any;
declare const buttonVariants: any;
declare const cn: any;
declare const router: any;
declare const navigate: any;
declare const setOpen: any;
declare const openPeople: any;
declare const url: string;
declare const id: string;
declare const openExternal: any;

// === Positive cases — must fire ===

export function Positive1() {
  return (
    <div>
      <Link to="/a" className={cn(buttonVariants({ variant: 'outline-mono', size: 'sm' }))}>
        View
      </Link>
      <Link to="/b" className={buttonVariants()}>
        Billing
      </Link>
      <a href="/c" className={cn(buttonVariants({ variant: 'outline' }), 'text-foreground')}>
        Manage
      </a>
    </div>
  );
}

export function Positive2() {
  return (
    <div>
      <Button onClick={() => void router.navigate({ to: '/members' })}>Members</Button>
      <Button
        onClick={() => {
          navigate({ to: '/billing' });
        }}
      >
        Billing
      </Button>
    </div>
  );
}

export function Positive3() {
  return (
    <div>
      <Button variant="outline-mono" size="sm" asChild>
        <Link to="/billing">Upgrade</Link>
      </Button>
      <Button render={<Link to="/plans" />}>Plans</Button>
      <a href={`/brains/${id}`} className={buttonVariants()}>
        Open
      </a>
    </div>
  );
}

// === Negative cases — must NOT fire ===

export function Negative1() {
  return (
    <div>
      <SettingsNavButton render={<Link to="/a" />}>View</SettingsNavButton>
      <Link to="/terms" className="underline underline-offset-4">
        Terms
      </Link>
      <Link to="/b" className={cn('flex items-center')}>
        Row
      </Link>
    </div>
  );
}

export function Negative2() {
  return (
    <div>
      <Button onClick={() => setOpen(true)}>Move</Button>
      <Button onClick={() => window.location.assign(url)}>Open checkout</Button>
      <Button onClick={openPeople}>Choose an Owner</Button>
      <Button className={buttonVariants()}>Save</Button>
    </div>
  );
}

export function Negative3() {
  return (
    <div>
      <a href={url} target="_blank" rel="noopener noreferrer" className={buttonVariants()}>
        Install
      </a>
      <a href="https://example.com/terms" className={buttonVariants({ size: 'sm' })}>
        Terms
      </a>
      <a
        href={url}
        className={buttonVariants({ variant: 'outline' })}
        onClick={() => openExternal(url)}
      >
        Release notes
      </a>
      <a href="//example.com" className={buttonVariants()}>
        Mirror
      </a>
      <Button asChild>
        <a href={url}>Checkout</a>
      </Button>
    </div>
  );
}
