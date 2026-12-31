/** What the commands of one job's tree say: the tool that keeps it running, whether it is only fetching over ssh, or neither. */
export declare function leftRunning(commands: string[]): {
    tool?: {
        why: string;
        service: boolean;
    };
    fetching: boolean;
};
