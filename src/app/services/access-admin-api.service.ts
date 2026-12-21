import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';

export interface WorkspaceUser {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'user' | 'technician';
  status: 'active' | 'invited' | 'disabled';
  areaAccess?: Record<string, boolean>;
  technician?: boolean;
  foreman?: boolean;
  accountRestriction?: '' | 'self' | 'super-admin' | 'other-locations';
}

type UsersResponse = {
  ok: boolean;
  items: WorkspaceUser[];
  tenantId: string;
};

type InvitationResponse = UsersResponse & {
  emailSent: boolean;
};

type MessageResponse = {
  ok: boolean;
  message?: string;
  error?: string;
};

@Injectable({ providedIn: 'root' })
export class AccessAdminApiService {
  constructor(private readonly http: HttpClient) {}

  listUsers(tenantId?: string) {
    const query = tenantId ? `?scope=users&tenantId=${encodeURIComponent(tenantId)}` : '?scope=users';
    return this.http.get<UsersResponse>(`/api/access${query}`);
  }

  inviteUser(payload: { name: string; email: string; role: WorkspaceUser['role']; tenantId?: string }) {
    return this.http.post<InvitationResponse>('/api/access', {
      op: 'invite-user',
      ...payload
    });
  }

  updateUserAccess(payload: { email: string; role?: WorkspaceUser['role']; areaAccess?: Record<string, boolean>; technician?: boolean; tenantId?: string }) {
    return this.http.post<UsersResponse>('/api/access', {
      op: 'update-user-access',
      ...payload
    });
  }

  setUserStatus(payload: { email: string; status: 'active' | 'disabled'; tenantId?: string }) {
    return this.http.post<UsersResponse>('/api/access', {
      op: 'set-user-status',
      ...payload
    });
  }

  deleteUser(payload: { email: string; tenantId?: string }) {
    return this.http.post<UsersResponse>('/api/access', {
      op: 'delete-user',
      ...payload
    });
  }

  resetUserPassword(payload: { email: string; tenantId?: string }) {
    return this.http.post<MessageResponse>('/api/access', {
      op: 'reset-user-password',
      ...payload
    });
  }

  requestPasswordReset(payload: { email: string; tenantId?: string }) {
    return this.http.post<MessageResponse>('/api/access', {
      op: 'request-password-reset',
      ...payload
    });
  }

  changeMyPassword(payload: { newPassword: string; currentPassword?: string }) {
    return this.http.post<MessageResponse>('/api/access', {
      op: 'change-my-password',
      ...payload
    });
  }
}
