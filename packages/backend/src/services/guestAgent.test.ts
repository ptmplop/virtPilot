import { describe, it, expect } from 'vitest';
import { agentMayListen } from './guestAgent.js';

// As libvirt 10.0 writes them in a running VM's definition.
const vm = (channels: string) => `<domain type='kvm' id='7'><devices>${channels}<serial type='pty'><target type='isa-serial' port='0'/></serial></devices></domain>`;
const agent = (state: string) => `<channel type='unix'>
      <source mode='bind' path='/run/libvirt/qemu/channel/7-web/org.qemu.guest_agent.0'/>
      <target type='virtio' name='org.qemu.guest_agent.0'${state}/>
      <alias name='channel0'/>
    </channel>`;
const spice = "<channel type='spicevmc'><target type='virtio' name='com.redhat.spice.0' state='disconnected'/></channel>";

describe('agentMayListen', () => {
  it('says no only where libvirt does, or where the VM has no channel for one', () => {
    expect(agentMayListen(vm(agent(" state='connected'")))).toBe(true);
    expect(agentMayListen(vm(agent(" state='disconnected'")))).toBe(false);
    // One that libvirt can't tell.
    expect(agentMayListen(vm(agent('')))).toBe(true);
    expect(agentMayListen(vm(''))).toBe(false);
    expect(agentMayListen('')).toBe(false);
  });

  it('goes by its own channel, not by another one', () => {
    expect(agentMayListen(vm(spice + agent(" state='connected'")))).toBe(true);
    expect(agentMayListen(vm(spice))).toBe(false);
  });
});
