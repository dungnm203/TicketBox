export interface WaitingRoomJoinResponse {
  position: number;
  estimatedWaitSeconds: number;
  degraded?: boolean;
}

export type WaitingRoomStatusResponse =
  | {
      status: 'admitted';
      admissionToken: string;
      expiresAt: string;
    }
  | {
      status: 'waiting';
      position: number | null;
      degraded?: boolean;
    };
